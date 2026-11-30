# Kubernetes credentials from Vault

Authenticates to [HashiCorp Vault](https://www.vaultproject.io/) using GitHub's OIDC token, then requests short-lived
credentials from Vault's [Kubernetes secrets engine](https://developer.hashicorp.com/vault/docs/secrets/kubernetes)
and returns a ready-to-use kubeconfig. No long-lived cluster credentials need to be stored in GitHub.

## Usage

The job must be allowed to request an OIDC token, so it needs the `id-token: write` permission:

```yaml
jobs:
  deploy:
    runs-on: ubuntu-latest
    permissions:
      id-token: write
      contents: read
    steps:
      - name: Get cluster credentials
        id: k8s
        uses: omelette-gay/vault-k8s-login-action@v1
        with:
          vault-server: https://vault.example.com
          vault-github-role: my-github-role
          vault-k8s-role: deploy
          vault-k8s-namespace: my-app
          k8s-controller-url: https://k8s.example.com:6443
          k8s-controller-ca: |
            -----BEGIN CERTIFICATE-----
            MIIB...
            -----END CERTIFICATE-----

      - name: Use the cluster
        env:
          KUBECONFIG_CONTENT: ${{ steps.k8s.outputs.kubeconfig }}
        run: |
          echo "$KUBECONFIG_CONTENT" > "$RUNNER_TEMP/kubeconfig"
          chmod 600 "$RUNNER_TEMP/kubeconfig"
          KUBECONFIG="$RUNNER_TEMP/kubeconfig" kubectl get pods
```

### Inputs

| Input                     | Required | Default      | Description                                                                          |
| ------------------------- | -------- | ------------ | ------------------------------------------------------------------------------------ |
| `vault-server`            | yes      |              | URL of the Vault server, e.g. `https://vault.example.com`.                           |
| `vault-github-mountpoint` | yes      | `github`     | Mount point of the JWT/OIDC auth method in Vault that trusts GitHub.                 |
| `vault-github-role`       | no       |              | Role in that auth method to log in as. Uses the method's default role if omitted.    |
| `vault-k8s-mountpoint`    | yes      | `kubernetes` | Mount point of the Kubernetes secrets engine.                                        |
| `vault-k8s-role`          | yes      |              | Role in the Kubernetes secrets engine to obtain credentials for.                     |
| `vault-k8s-namespace`     | yes      | `default`    | Kubernetes namespace to request credentials for.                                     |
| `cluster-role-binding`    | yes      | `false`      | Set to `true` to have Vault bind the credentials to a cluster role, not a namespace. |
| `ttl`                     | no       |              | TTL of the k8s credentials, e.g. `10m`. Uses the Vault role's TTL if omitted.        |
| `k8s-controller-url`      | yes      |              | URL of the Kubernetes API server, embedded in the kubeconfig.                        |
| `k8s-controller-ca`       | yes      |              | PEM-encoded CA certificate for the Kubernetes API server.                            |

### Outputs

| Output       | Description                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------- |
| `kubeconfig` | A kubeconfig (as JSON, which `kubectl` accepts) containing a single `default` context authenticated by the token. |

The Vault and Kubernetes tokens are registered as secrets, so they are masked in logs. Write the kubeconfig to a file
with restricted permissions, as above, rather than printing it.

When the job finishes, the action revokes its Vault token, which also revokes the k8s credentials, so they can't be
used after the job even if their TTL hasn't run out. This uses `auth/token/revoke-self`, which Vault's `default`
policy allows. If the Vault role sets `token_no_default_policy`, grant `update` on `auth/token/revoke-self` in its
policy instead. If revocation fails, the action logs a warning and the credentials expire at their TTL.

### Vault setup

The action expects the following to already exist in Vault. See Vault's documentation for the details of each:

1. A [JWT/OIDC auth method](https://developer.hashicorp.com/vault/docs/auth/jwt) mounted at `vault-github-mountpoint`,
   configured to trust GitHub's token issuer (`oidc_discovery_url` and `bound_issuer` set to
   `https://token.actions.githubusercontent.com`).
2. A role on that auth method matching `vault-github-role`. Restrict it with `bound_audiences` and `bound_claims`
   (for example, to your repository, branch or environment) so that only the workflows you intend can log in. The
   token's audience is `https://github.com/<owner>` unless you've customised it.
3. A policy on that role allowing `update` on `<vault-k8s-mountpoint>/creds/<vault-k8s-role>`.
4. The [Kubernetes secrets engine](https://developer.hashicorp.com/vault/docs/secrets/kubernetes) mounted at
   `vault-k8s-mountpoint`, with a role named `vault-k8s-role`.

### Troubleshooting

- `Unable to get ACTIONS_ID_TOKEN_REQUEST_URL env variable`: the job is missing `permissions: id-token: write`.
- `Unexpected response (403) ... when authenticating`: the Vault role's bound audience or claims don't match the
  workflow's token, or the role name is wrong.
- `Unexpected response (403) ... when obtaining k8s credentials`: the role's policy doesn't allow access to the
  Kubernetes secrets engine role.

## Dev quick start

- Have Node 24 installed
- `npm install`
- `npm test`

The action runs from two bundles, `dist/index.js` and the post-job `dist/post.js`, built with esbuild (`npm run build`). `dist/` is not committed to
`main`; it's only committed on release commits. `npm test` runs prettier, eslint, a type check and the unit tests.

## Releasing

Releases are made by the `Release` workflow (`.github/workflows/release.yml`):

1. Bump `version` in `package.json` (plain `MAJOR.MINOR.PATCH`) in a PR and merge it.
2. Run the `Release` workflow from `main` (Actions tab, or `gh workflow run release.yml`).

The workflow runs the tests, builds `dist/`, and commits it (force-added, as `dist/` is gitignored) to a release
commit that is a child of `main` but not on any branch. That commit gets the exact `vX.Y.Z` tag and the floating major
tag (for example `v1`) is moved to it, then a GitHub Release is created with generated notes.

`vX.Y.Z` tags are immutable (see the repository's tag ruleset), so a version can never be re-released: if something is
wrong, bump the version and release again. If the workflow fails after pushing the tag but before creating the
release, create the release for the existing tag by hand (`gh release create vX.Y.Z --verify-tag --generate-notes`).

### Publishing to the GitHub Marketplace

Marketplace publishing can only be done in the web UI. When the workflow has created a release, edit it, tick "Publish
this Action to the GitHub Marketplace" and choose categories. This needs to be done once for the first listing, and may
need repeating for later releases to appear as new Marketplace versions.
