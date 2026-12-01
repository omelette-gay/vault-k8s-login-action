import {
  getInput,
  getIDToken,
  getState,
  saveState,
  setSecret,
  setOutput,
  setFailed,
  warning,
} from "@actions/core";
import { HttpClient, HttpCodes } from "@actions/http-client";
import { BearerCredentialHandler } from "@actions/http-client/lib/auth";

export class VaultError extends Error {}

const VAULT_TOKEN_STATE = "vault-token";

async function readJsonBody(
  response: { readBody(): Promise<string> },
  description: string,
): Promise<unknown> {
  const raw = await response.readBody();
  try {
    return JSON.parse(raw);
  } catch {
    throw new VaultError(`Response from Vault when ${description} was not valid JSON`);
  }
}

export async function authenticateToVault({
  httpClient,
  vaultServer,
  authMountpoint,
  authRole,
  githubToken,
}: {
  httpClient: HttpClient;
  vaultServer: string;
  authMountpoint: string;
  authRole?: string;
  githubToken: string;
}): Promise<string> {
  const response = await httpClient.post(
    `${vaultServer}/v1/auth/${authMountpoint}/login`,
    JSON.stringify({ role: authRole, jwt: githubToken }),
  );

  if (response.message.statusCode !== HttpCodes.OK) {
    throw new VaultError(
      `Unexpected response (${response.message.statusCode}) from ${vaultServer}/v1/auth/${authMountpoint}/login when authenticating: ${await response.readBody()}`,
    );
  }

  const body = (await readJsonBody(response, "authenticating")) as {
    auth?: { client_token?: string };
  } | null;
  const token = body?.auth?.client_token;

  if (!token) {
    throw new VaultError("Auth token was not present in response from Vault");
  }

  return token;
}

export async function obtainK8sCredentials({
  httpClient,
  vaultServer,
  k8sMountpoint,
  k8sRole,
  k8sNamespace,
  clusterRoleBinding,
  ttl,
}: {
  httpClient: HttpClient;
  vaultServer: string;
  k8sMountpoint: string;
  k8sRole: string;
  k8sNamespace?: string;
  clusterRoleBinding: boolean;
  ttl?: string;
}): Promise<string> {
  const requestBody: { [key: string]: string | boolean | undefined } = {
    kubernetes_namespace: k8sNamespace,
  };
  if (clusterRoleBinding) {
    requestBody.cluster_role_binding = true;
  }
  if (ttl) {
    requestBody.ttl = ttl;
  }

  const response = await httpClient.post(
    `${vaultServer}/v1/${k8sMountpoint}/creds/${k8sRole}`,
    JSON.stringify(requestBody),
  );

  if (response.message.statusCode !== HttpCodes.OK) {
    throw new VaultError(
      `Unexpected response (${response.message.statusCode}) from ${vaultServer}/v1/${k8sMountpoint}/creds/${k8sRole} when obtaining k8s credentials: ${await response.readBody()}`,
    );
  }

  const body = (await readJsonBody(response, "obtaining k8s credentials")) as {
    data?: { service_account_token?: string };
  } | null;
  const token = body?.data?.service_account_token;

  if (!token) {
    throw new VaultError("k8s token was not present in response from Vault");
  }

  return token;
}

export function buildKubeconfig({
  controllerUrl,
  controllerCa,
  token,
}: {
  controllerUrl: string;
  controllerCa: string;
  token: string;
}) {
  return {
    apiVersion: "v1",
    kind: "Config",
    "current-context": "default",
    clusters: [
      {
        name: "default",
        cluster: {
          "certificate-authority-data": Buffer.from(controllerCa).toString("base64"),
          server: controllerUrl,
        },
      },
    ],
    contexts: [{ name: "default", context: { cluster: "default", user: "default" } }],
    preferences: {},
    users: [{ name: "default", user: { token } }],
  };
}

export async function run(): Promise<void> {
  try {
    // Read and validate every input up front, so that a missing input fails
    // before any credentials are issued by Vault.
    const vaultServer = getInput("vault-server", { required: true }).replace(/\/+$/, "");
    const authMountpoint = getInput("vault-github-mountpoint", { required: true });
    const authRole = getInput("vault-github-role");
    const k8sMountpoint = getInput("vault-k8s-mountpoint", { required: true });
    const k8sRole = getInput("vault-k8s-role", { required: true });
    const k8sNamespace = getInput("vault-k8s-namespace");
    const clusterRoleBinding = getInput("cluster-role-binding") === "true";
    const ttl = getInput("ttl");
    const controllerUrl = getInput("k8s-controller-url", { required: true });
    const controllerCa = getInput("k8s-controller-ca", { required: true });

    const httpClient = new HttpClient();

    const githubToken = await getIDToken();
    const vaultToken = await authenticateToVault({
      httpClient,
      vaultServer,
      authMountpoint,
      authRole,
      githubToken,
    });
    setSecret(vaultToken);
    saveState(VAULT_TOKEN_STATE, vaultToken);
    httpClient.handlers.push(new BearerCredentialHandler(vaultToken));

    const k8sToken = await obtainK8sCredentials({
      httpClient,
      vaultServer,
      k8sMountpoint,
      k8sRole,
      k8sNamespace,
      clusterRoleBinding,
      ttl,
    });
    setSecret(k8sToken);

    setOutput("kubeconfig", buildKubeconfig({ controllerUrl, controllerCa, token: k8sToken }));
  } catch (error) {
    setFailed(error instanceof Error ? error.message : String(error));
  }
}

// Revoking the Vault token also revokes the k8s credentials lease it created,
// so Vault deletes the service account token as soon as the job ends.
export async function post(): Promise<void> {
  const vaultToken = getState(VAULT_TOKEN_STATE);
  if (!vaultToken) {
    return;
  }
  setSecret(vaultToken);

  try {
    const vaultServer = getInput("vault-server", { required: true }).replace(/\/+$/, "");
    const httpClient = new HttpClient(undefined, [new BearerCredentialHandler(vaultToken)]);
    const response = await httpClient.post(`${vaultServer}/v1/auth/token/revoke-self`, "");
    const statusCode = response.message.statusCode;
    // Always consume the body, even when empty: an unread response holds its socket open, which
    // keeps Node running until the server closes the idle connection.
    const body = await response.readBody();
    // Revocation is best-effort: the credentials still expire at their TTL, so don't fail the job.
    if (!statusCode || statusCode < 200 || statusCode >= 300) {
      warning(
        `Unexpected response (${statusCode}) from Vault when revoking token, credentials will remain valid until they expire: ${body}`,
      );
    }
  } catch (error) {
    warning(
      `Failed to revoke Vault token, credentials will remain valid until they expire: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
