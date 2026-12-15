'use strict';

// P2 M1 (2026-12-15): SINGLE source for the latest shipped app version.
// Before this, three sources disagreed: hardcoded 92/1.0.91 in
// configController, DB default 1.0.0, app 143/1.0.142 — so the in-app
// update check never fired. Live /api/app/version already returned
// 143/1.0.142 on 2026-12-15 while this tree still said 92 (deploy-copy
// drift); this file makes the source match reality.
//
// FINAL phase bumps the app to the next version — bump HERE in the same
// change so backend and app never drift again. Admin panel may override
// latestAppVersion in DB (validated semver); getAppVersion prefers a
// valid DB value, else this constant.
const LATEST_VERSION_CODE = 143;
const LATEST_VERSION_NAME = '1.0.142';

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
function isValidVersionName(v) {
    return typeof v === 'string' && SEMVER_RE.test(v.trim());
}

module.exports = { LATEST_VERSION_CODE, LATEST_VERSION_NAME, isValidVersionName };
