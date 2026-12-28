# Counter desktop releases

Run from a clean `main` checkout with push access to `biolgy/counter`. Install the repository versions of Node.js and pnpm, then run `pnpm install --frozen-lockfile`, `pnpm run build --profile local` and `pnpm run check:counter`.

```sh
pnpm release 0.3.1-beta.2
```

Choose a new version for each release. Use a plain version such as `0.3.1` for Stable. The command creates an annotated local tag, then pushes the branch and tag atomically to the Counter remote. A normal branch push does not publish binaries. You can also push a matching tag manually. Use the GitHub Actions release workflow with the **tag** selected to retry a transient failure on the same commit. Never move a published tag.

## Before announcing the release

- Check that all three packaging jobs and their bundled runtime checks succeeded.
- Check that the release contains two DMGs, two upgrade ZIPs, one EXE, `SHA256SUMS.txt` and its detached binary signature. Check the prerelease flag.
- Use an older installed build in a disposable workspace. Check the channel, download, cancel a restart and then install when idle. Verify the version and settings on restart. Dev mode disables the updater.
- Test Stable and Beta independently. An installed client can only upgrade to a higher SemVer. The GitHub feed considers the latest 100 published entries. Keep at least one supported stable version within this window.

## Trust and recovery

The release job reads the Ed25519 private key from the GitHub Actions secret `COUNTER_RELEASE_KEY`. Keep an encrypted backup outside the repository. Protect tag creation and workflow changes. The verification key lives in `apps/desktop/src/updater/key.ts`. A new public key must reach old clients in a release trusted by their existing key before using it to sign subsequent releases. If the signing key is compromised, stop publishing and distribute a new trusted installer independently.

The detached signature authenticates the exact checksum list, including versioned filenames. It does not replace platform signing or Apple notarization. On Mac, an update stages a sibling app beside the existing writable copy. The helper retains the previous bundle until workspace startup is acknowledged. If launch fails or exits early it attempts to restore the old bundle. A hung launch can leave the backup in a hidden `.counter-update-*` directory next to the app. Windows uses the interactive NSIS installer. Reinstall from a known good release if installation fails. Back up user data before an incompatible migration. Restoring an executable does not reverse a database migration.
