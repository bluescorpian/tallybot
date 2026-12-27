import manifest from "../package.json" with { type: "json" };

/** The app's version: a release keeps the sidecar's package.json equal to it (`check-release.mjs`). */
export const APP_VERSION: string = manifest.version;
