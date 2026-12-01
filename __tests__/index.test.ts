import { beforeEach, describe, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  getInput: vi.fn(),
  getIDToken: vi.fn(),
  setSecret: vi.fn(),
  setOutput: vi.fn(),
  setFailed: vi.fn(),
  saveState: vi.fn(),
  getState: vi.fn(),
  warning: vi.fn(),
}));
const http = vi.hoisted(() => ({
  post: vi.fn(),
  handlers: [] as unknown[],
  constructedWith: [] as unknown[][],
}));

vi.mock("@actions/core", () => core);
vi.mock("@actions/http-client", () => ({
  HttpCodes: { OK: 200 },
  HttpClient: class {
    post = http.post;
    handlers = http.handlers;
    constructor(...args: unknown[]) {
      http.constructedWith.push(args);
    }
  },
}));
vi.mock("@actions/http-client/lib/auth", () => ({
  BearerCredentialHandler: class {
    constructor(public token: string) {}
  },
}));

import { buildKubeconfig, post, run } from "../run.js";

const inputs: Record<string, string> = {
  "vault-server": "https://vault.example.com//",
  "vault-github-mountpoint": "github",
  "vault-github-role": "my-role",
  "vault-k8s-mountpoint": "kubernetes",
  "vault-k8s-role": "deploy",
  "vault-k8s-namespace": "apps",
  "cluster-role-binding": "false",
  "k8s-controller-url": "https://k8s.example.com",
  "k8s-controller-ca": "-----BEGIN CERTIFICATE-----",
};

const reply = (statusCode: number, body: string) => ({
  message: { statusCode },
  readBody: async () => body,
});

beforeEach(() => {
  vi.resetAllMocks();
  http.handlers.length = 0;
  http.constructedWith.length = 0;
  core.getInput.mockImplementation((name: string, opts?: { required?: boolean }) => {
    const value = inputs[name] ?? "";
    if (opts?.required && !value) throw new Error(`Input required and not supplied: ${name}`);
    return value;
  });
  core.getIDToken.mockResolvedValue("gh-jwt");
});

describe("run", () => {
  it("logs in to Vault, fetches credentials and outputs a kubeconfig", async () => {
    http.post
      .mockResolvedValueOnce(reply(200, JSON.stringify({ auth: { client_token: "vault-token" } })))
      .mockResolvedValueOnce(
        reply(200, JSON.stringify({ data: { service_account_token: "k8s-token" } })),
      );

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(http.post).toHaveBeenNthCalledWith(
      1,
      "https://vault.example.com/v1/auth/github/login",
      JSON.stringify({ role: "my-role", jwt: "gh-jwt" }),
    );
    expect(http.post).toHaveBeenNthCalledWith(
      2,
      "https://vault.example.com/v1/kubernetes/creds/deploy",
      JSON.stringify({ kubernetes_namespace: "apps" }),
    );
    expect(http.handlers).toHaveLength(1);
    expect(core.setSecret).toHaveBeenCalledWith("vault-token");
    expect(core.saveState).toHaveBeenCalledWith("vault-token", "vault-token");
    expect(core.setSecret).toHaveBeenCalledWith("k8s-token");
    expect(core.setOutput).toHaveBeenCalledWith(
      "kubeconfig",
      buildKubeconfig({
        controllerUrl: "https://k8s.example.com",
        controllerCa: inputs["k8s-controller-ca"],
        token: "k8s-token",
      }),
    );
  });

  it("requests a cluster role binding when asked", async () => {
    inputs["cluster-role-binding"] = "true";
    http.post
      .mockResolvedValueOnce(reply(200, JSON.stringify({ auth: { client_token: "t" } })))
      .mockResolvedValueOnce(reply(200, JSON.stringify({ data: { service_account_token: "k" } })));

    try {
      await run();
    } finally {
      inputs["cluster-role-binding"] = "false";
    }

    expect(http.post.mock.calls[1][1]).toBe(
      JSON.stringify({ kubernetes_namespace: "apps", cluster_role_binding: true }),
    );
  });

  it("requests a TTL when given", async () => {
    inputs.ttl = "10m";
    http.post
      .mockResolvedValueOnce(reply(200, JSON.stringify({ auth: { client_token: "t" } })))
      .mockResolvedValueOnce(reply(200, JSON.stringify({ data: { service_account_token: "k" } })));

    try {
      await run();
    } finally {
      delete inputs.ttl;
    }

    expect(http.post.mock.calls[1][1]).toBe(
      JSON.stringify({ kubernetes_namespace: "apps", ttl: "10m" }),
    );
  });

  it("fails before contacting Vault when a later input is missing", async () => {
    const saved = inputs["k8s-controller-ca"];
    inputs["k8s-controller-ca"] = "";
    try {
      await run();
    } finally {
      inputs["k8s-controller-ca"] = saved;
    }

    expect(core.setFailed).toHaveBeenCalledWith(
      "Input required and not supplied: k8s-controller-ca",
    );
    expect(core.getIDToken).not.toHaveBeenCalled();
    expect(http.post).not.toHaveBeenCalled();
  });

  it("fails when Vault rejects the login", async () => {
    http.post.mockResolvedValueOnce(reply(403, "permission denied"));

    await run();

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining("(403)"));
    expect(core.setOutput).not.toHaveBeenCalled();
  });

  it("fails when the login response has no token", async () => {
    http.post.mockResolvedValueOnce(reply(200, "{}"));

    await run();

    expect(core.setFailed).toHaveBeenCalledWith(
      "Auth token was not present in response from Vault",
    );
  });

  it("fails clearly when Vault returns non-JSON", async () => {
    http.post.mockResolvedValueOnce(reply(200, "<html>"));

    await run();

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining("not valid JSON"));
  });

  it("fails when the k8s credentials response has no token", async () => {
    http.post
      .mockResolvedValueOnce(reply(200, JSON.stringify({ auth: { client_token: "t" } })))
      .mockResolvedValueOnce(reply(200, JSON.stringify({ data: {} })));

    await run();

    expect(core.setFailed).toHaveBeenCalledWith("k8s token was not present in response from Vault");
    expect(core.setOutput).not.toHaveBeenCalled();
  });

  it("fails when the GitHub ID token cannot be obtained", async () => {
    core.getIDToken.mockRejectedValue(new Error("no id-token permission"));

    await run();

    expect(core.setFailed).toHaveBeenCalledWith("no id-token permission");
  });
});

describe("post", () => {
  it("revokes the Vault token saved by the main step", async () => {
    core.getState.mockReturnValue("vault-token");
    const response = reply(204, "");
    const readBody = vi.spyOn(response, "readBody");
    http.post.mockResolvedValueOnce(response);

    await post();

    // An unread response keeps the socket, and so the step, alive until the server times it out.
    expect(readBody).toHaveBeenCalled();

    expect(core.setSecret).toHaveBeenCalledWith("vault-token");
    expect(http.post).toHaveBeenCalledWith(
      "https://vault.example.com/v1/auth/token/revoke-self",
      "",
    );
    expect(http.constructedWith[0][1]).toEqual([{ token: "vault-token" }]);
    expect(core.warning).not.toHaveBeenCalled();
  });

  it("does nothing when the main step never logged in", async () => {
    core.getState.mockReturnValue("");

    await post();

    expect(http.post).not.toHaveBeenCalled();
  });

  it("warns rather than fails when Vault refuses the revocation", async () => {
    core.getState.mockReturnValue("vault-token");
    http.post.mockResolvedValueOnce(reply(403, "permission denied"));

    await post();

    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining("(403)"));
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("warns rather than fails when Vault is unreachable", async () => {
    core.getState.mockReturnValue("vault-token");
    http.post.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    await post();

    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining("ECONNREFUSED"));
    expect(core.setFailed).not.toHaveBeenCalled();
  });
});

describe("buildKubeconfig", () => {
  it("base64-encodes the CA and embeds the token", () => {
    const config = buildKubeconfig({
      controllerUrl: "https://k",
      controllerCa: "ca",
      token: "tok",
    });

    expect(config.clusters[0].cluster).toEqual({
      "certificate-authority-data": "Y2E=",
      server: "https://k",
    });
    expect(config.users[0].user.token).toBe("tok");
  });
});
