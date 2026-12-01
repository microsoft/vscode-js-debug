/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { stub } from 'sinon';
import Cdp from '../cdp/api';
import { upcastPartial } from '../common/objUtils';
import { IRenameProvider, RenameMapping } from '../common/sourceMaps/renameProvider';
import Dap from '../dap/api';
import { IScopeRef, VariableStore } from './variableStore';

describe('VariableStore setVariable in scopes', () => {
  function setup(isObjectBased: boolean) {
    const evaluateOnCallFrame = stub().resolves({ result: { type: 'number', value: 42 } });
    // CDP requests which fail resolve to undefined.
    const setVariableValue = stub().resolves(undefined);
    const callFunctionOn = stub().resolves({ result: { type: 'boolean', value: true } });
    const renameProvider = upcastPartial<IRenameProvider>({
      provideOnStackframe: async () =>
        upcastPartial<RenameMapping>({ getOriginalName: () => undefined }),
    });
    const store = new VariableStore(
      renameProvider,
      upcastPartial<Cdp.Api>({
        Debugger: upcastPartial<Cdp.DebuggerApi>({ evaluateOnCallFrame, setVariableValue }),
        Runtime: upcastPartial<Cdp.RuntimeApi>({ callFunctionOn }),
      }),
      upcastPartial<Dap.Api>({}),
      upcastPartial({}),
      upcastPartial({}),
      upcastPartial({}),
    );
    const scope = store.createScope(
      { type: 'object', objectId: 'scope' },
      upcastPartial<IScopeRef>({
        stackFrame: upcastPartial({}),
        callFrameId: 'frame',
        scopeNumber: 0,
        isObjectBased,
      }),
      [],
    );
    const set = () => store.setVariable({ variablesReference: scope.id, name: 'a', value: '42' });

    return { set, setVariableValue, callFunctionOn };
  }

  it('reports an error if the variable could not be set', async () => {
    const { set } = setup(false);

    const error = await set().then(() => undefined, (e: Error) => e);
    expect(error?.message).to.contain('Unable to set variable value');
  });

  it('sets a property of the object in an object-based scope', async () => {
    const { set, setVariableValue, callFunctionOn } = setup(true);

    const result = await set();
    expect(result.value).to.equal('42');
    expect(setVariableValue.called).to.be.false;
    expect(callFunctionOn.firstCall.args[0]).to.deep.include({
      objectId: 'scope',
      arguments: [{ value: 'a' }, { value: 42 }],
    });
  });

  it('sets a variable via setVariableValue in a non-object-based scope', async () => {
    const { set, setVariableValue, callFunctionOn } = setup(false);
    setVariableValue.resolves({});

    const result = await set();
    expect(result.value).to.equal('42');
    expect(callFunctionOn.called).to.be.false;
    expect(setVariableValue.firstCall.args[0]).to.deep.equal({
      callFrameId: 'frame',
      scopeNumber: 0,
      variableName: 'a',
      newValue: { value: 42 },
    });
  });

  it('reports an error when the property is missing on an object-based scope', async () => {
    const { set, callFunctionOn } = setup(true);
    callFunctionOn.resolves({ result: { type: 'boolean', value: false } });

    const error = await set().then(() => undefined, (e: Error) => e);
    expect(error?.message).to.contain('Unable to set variable value');
  });

  it('surfaces exceptions thrown when setting an object-based scope property', async () => {
    const { set, callFunctionOn } = setup(true);
    callFunctionOn.resolves({
      result: { type: 'object', subtype: 'error' },
      exceptionDetails: {
        exceptionId: 1,
        text: 'Uncaught',
        lineNumber: 0,
        columnNumber: 0,
        exception: {
          type: 'object',
          subtype: 'error',
          description: 'TypeError: Cannot assign to read only property',
        },
      },
    });

    const error = await set().then(() => undefined, (e: Error) => e);
    expect(error?.message).to.contain('Cannot assign to read only property');
  });
});
