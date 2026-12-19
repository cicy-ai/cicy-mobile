// Copyright 2026 CiCy AI
// SPDX-License-Identifier: Apache-2.0

// Sign the release APK with OUR keystore instead of the template's
// debug.keystore. That debug key ships inside every React Native / Expo
// template with a published password — anyone can sign an APK Android accepts
// as an update of this app (and so inherit its data and granted permissions).
//
// The keystore comes from the environment so no secret is ever written into
// the repo or the generated project:
//   CICY_KEYSTORE_FILE      absolute path to the PKCS#12 keystore
//   CICY_KEYSTORE_PASSWORD  store + key password
//   CICY_KEY_ALIAS          key alias (default "cicy")
// Without CICY_KEYSTORE_FILE (local `expo run:android --variant release`) the
// build falls back to the debug key; CI refuses to publish such an APK (see
// the "Verify APK signer" step in .github/workflows/deploy.yml).
const { withAppBuildGradle } = require('@expo/config-plugins');

const SIGNING_CONFIG = `
        release {
            if (System.getenv('CICY_KEYSTORE_FILE')) {
                storeFile file(System.getenv('CICY_KEYSTORE_FILE'))
                storeType 'pkcs12'
                storePassword System.getenv('CICY_KEYSTORE_PASSWORD')
                keyAlias System.getenv('CICY_KEY_ALIAS') ?: 'cicy'
                keyPassword System.getenv('CICY_KEYSTORE_PASSWORD')
            }
        }`;

module.exports = function withReleaseSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    let src = cfg.modResults.contents;
    if (src.includes("System.getenv('CICY_KEYSTORE_FILE')")) return cfg;

    // 1. add signingConfigs.release next to signingConfigs.debug
    const debugBlock = /(signingConfigs\s*\{\s*debug\s*\{[^}]*\})/;
    if (!debugBlock.test(src)) throw new Error('withReleaseSigning: signingConfigs.debug block not found in app/build.gradle');
    src = src.replace(debugBlock, `$1${SIGNING_CONFIG}`);

    // 2. buildTypes.release → that config (the template points it at debug)
    const releaseType = /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?signingConfig\s+)signingConfigs\.debug/;
    if (!releaseType.test(src)) throw new Error('withReleaseSigning: buildTypes.release signingConfig not found in app/build.gradle');
    src = src.replace(releaseType, "$1(System.getenv('CICY_KEYSTORE_FILE') ? signingConfigs.release : signingConfigs.debug)");

    cfg.modResults.contents = src;
    return cfg;
  });
};
