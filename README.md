# vault-k8s-login-action

Authenticates to Vault using a GitHub token in order to load credentials for a Kubernetes cluster

## Dev quick start

- Have Node 24 installed
- `npm install`
- `npm test`

The action runs from a single bundle, `dist/index.js`, built with esbuild (`npm run build`). `dist/` is not committed to
`main`; it's only committed on release commits. `npm test` runs prettier, eslint, a type check and the unit tests.

To prepare a release (this will be replaced by a release workflow):

Edit the version in package.json, then

```shell
npm ci
npm test
npm run build
git add -f dist
git commit -am "release v$(jq -r .version < package.json)"
git tag v$(jq -r .version < package.json)
git tag -f v$(jq -r .version < package.json | cut -d. -f1)
git push -f --tags
git reset --hard origin/main
```
