'use strict';

const runtimeIdentity = require('../src/shared/runtime_identity.cjs');

function runtimeExpectation(userDataDir) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim()) {
    throw new TypeError('E2E runtime identity requires the instance userDataDir');
  }
  return runtimeIdentity.makeRuntimeExpectation(
    runtimeIdentity.getRuntimeIdentity({ userDataDir })
  );
}

module.exports = { runtimeExpectation };
