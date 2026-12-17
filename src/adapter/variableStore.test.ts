/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import Cdp from '../cdp/api';
import { upcastPartial } from '../common/objUtils';
import { IRenameProvider, RenameMapping } from '../common/sourceMaps/renameProvider';
import Dap from '../dap/api';
import { IScopeRef, VariableStore } from './variableStore';

describe('VariableStore', () => {
  it('uses the accessor of an extra scope property in evaluate names', async () => {
    const cdp = upcastPartial<Cdp.Api>({
      Runtime: upcastPartial<Cdp.RuntimeApi>({
        getProperties: async ({ objectId, accessorPropertiesOnly }) => ({
          result: objectId === 'returned' && !accessorPropertiesOnly
            ? [{
              name: 'a',
              value: { type: 'number', value: 1, description: '1' },
              configurable: true,
              enumerable: true,
              isOwn: true,
            }]
            : [],
        }),
        callFunctionOn: async () => undefined,
      }),
    });
    const renameProvider = upcastPartial<IRenameProvider>({
      provideOnStackframe: async () =>
        upcastPartial<RenameMapping>({ getOriginalName: () => undefined }),
    });
    const store = new VariableStore(
      renameProvider,
      cdp,
      upcastPartial<Dap.Api>({}),
      upcastPartial({}),
      upcastPartial({}),
      upcastPartial({}),
    );
    const scope = store.createScope(
      { type: 'object', objectId: 'scope' },
      upcastPartial<IScopeRef>({ stackFrame: upcastPartial({}) }),
      [{
        name: 'Return value',
        accessor: '$returnValue',
        value: { type: 'object', objectId: 'returned', description: 'Object' },
      }],
    );

    const [returned] = await store.getVariables({ variablesReference: scope.id });
    expect(returned.name).to.equal('Return value');
    expect(returned.evaluateName).to.equal('$returnValue');

    const children = await store.getVariables({
      variablesReference: returned.variablesReference,
    });
    expect(children.map(c => c.evaluateName)).to.deep.equal(['$returnValue.a']);
  });
});
