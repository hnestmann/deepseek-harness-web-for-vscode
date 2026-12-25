// Unit tests for commands.ts trusted-host discovery, using a minimal vscode stub.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");

let asExternalUriImpl = async () => undefined;
const vscodeStub = {
  env: {
    language: "en",
    asExternalUri: (uri) => asExternalUriImpl(uri),
  },
  Uri: {
    parse: (value) => ({ scheme: "http", authority: "127.0.0.1:0", value }),
  },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return vscodeStub;
  return originalLoad.apply(this, arguments);
};
const { externalTrustedHosts, startServer } = require("../out/commands.js");
Module._load = originalLoad;

test("externalTrustedHosts returns the proxied authority", async () => {
  asExternalUriImpl = async () => ({ scheme: "https", authority: "code.example.com" });
  assert.deepEqual(await externalTrustedHosts(), ["code.example.com"]);
});

test("externalTrustedHosts keeps a non-default port", async () => {
  asExternalUriImpl = async () => ({ scheme: "https", authority: "code.example.com:8443" });
  assert.deepEqual(await externalTrustedHosts(), ["code.example.com:8443"]);
});

test("externalTrustedHosts ignores loopback authorities", async () => {
  for (const authority of ["127.0.0.1:45201", "localhost:8080", "[::1]:8080"]) {
    asExternalUriImpl = async () => ({ scheme: "http", authority });
    assert.deepEqual(await externalTrustedHosts(), [], `loopback ${authority} must not be trusted`);
  }
});

test("externalTrustedHosts returns [] when asExternalUri fails", async () => {
  asExternalUriImpl = async () => {
    throw new Error("no external URI");
  };
  assert.deepEqual(await externalTrustedHosts(), []);
});

test("startServer forwards discovered trusted hosts to manager.start", async () => {
  asExternalUriImpl = async () => ({ scheme: "https", authority: "code.example.com" });
  let received;
  const manager = {
    start: async (opts) => {
      received = opts;
      return "http://127.0.0.1:1234";
    },
  };
  const url = await startServer(manager, { cwd: "/workspace" });
  assert.equal(url, "http://127.0.0.1:1234");
  assert.deepEqual(received, { cwd: "/workspace", trustedHosts: ["code.example.com"] });
});

test("startServer respects explicit trustedHosts without discovery", async () => {
  asExternalUriImpl = async () => {
    throw new Error("asExternalUri must not be called");
  };
  let received;
  const manager = {
    start: async (opts) => {
      received = opts;
      return "http://127.0.0.1:1234";
    },
  };
  await startServer(manager, { cwd: "/workspace", trustedHosts: ["explicit.example.com"] });
  assert.deepEqual(received.trustedHosts, ["explicit.example.com"]);
});
