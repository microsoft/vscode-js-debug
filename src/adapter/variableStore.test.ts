/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { stub } from 'sinon';
import Cdp from '../cdp/api';
import { upcastPartial } from '../common/objUtils';
import { IRenameProvider, RenameMapping } from '../common/sourceMaps/renameProvider';
import Dap from '../dap/api';
import { StackFrame } from './stackTrace';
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

  it('sets the return value via Debugger.setReturnValue in setVariable', async () => {
    const setReturnValue = stub().resolves({});
    const cdp = upcastPartial<Cdp.Api>({
      Debugger: upcastPartial<Cdp.DebuggerApi>({
        evaluateOnCallFrame: async () => ({
          result: { type: 'number', value: 42, description: '42' },
        }),
        setReturnValue,
      }),
      Runtime: upcastPartial<Cdp.RuntimeApi>({
        getProperties: async () => ({ result: [] }),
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
    const updateReturnValue = stub();
    const scope = store.createScope(
      { type: 'object', objectId: 'scope' },
      upcastPartial<IScopeRef>({
        callFrameId: 'cf-1',
        stackFrame: upcastPartial<StackFrame>({ updateReturnValue }),
      }),
      [{
        name: 'Return value',
        accessor: '$returnValue',
        value: { type: 'number', value: 1, description: '1' },
      }],
    );

    const updated = await store.setVariable({
      variablesReference: scope.id,
      name: 'Return value',
      value: '42',
    });

    expect(updated.value).to.equal('42');
    expect(setReturnValue.calledOnceWithExactly({ newValue: { value: 42 } })).to.be.true;
    expect(updateReturnValue.calledOnce).to.be.true;

    const [refreshed] = await store.getVariables({ variablesReference: scope.id });
    expect(refreshed.value).to.equal('42');
    expect(refreshed.evaluateName).to.equal('$returnValue');
  });
});
