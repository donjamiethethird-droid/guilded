import express from "express";
import cors from "cors";
import bodyParser from "body-parser";
import crypto from "crypto";
import fs from "fs";
import https from "https";
import path from "path";
import { fileURLToPath } from "url";
import { Server as SocketIOServer } from "socket.io";

const HARDCODED_USER_ID = "ZdNgMeGm";

// In-memory storage
let users = new Map();
let guilds = new Map();
let channels = new Map();
let messages = new Map();
let tokens = new Map();
// Events storage for /api/data/event
let events = new Map(); // key: streamId (or channel), value: array of events

const app = express();
app.use(cors());
app.use(bodyParser.json());

// Add production-like default response headers (mimic CDN/proxy)
// Add production-like default response headers
app.use((req, res, next) => {
    let authenticatedAs = "None";
    
    // Check Authorization header first
    const auth = req.get("authorization") || "";
    const m = auth.match(/^Bearer (.+)$/i);
    if (m) {
        const token = m[1];
        const uid = tokens.get(token);
        if (uid) authenticatedAs = uid;
    }
    
    // Fallback: Check cookies if header is missing (bundle.js sometimes relies on cookies)
    if (authenticatedAs === "None" && req.headers.cookie) {
        const cookies = req.headers.cookie.split(';').reduce((acc, cookie) => {
            const [key, value] = cookie.trim().split('=');
            acc[key] = value;
            return acc;
        }, {});
        if (cookies.hm_token) {
             const uid = tokens.get(cookies.hm_token);
             if (uid) authenticatedAs = uid;
        }
    }

    res.set({
        'Connection': 'keep-alive',
        'Is-Upcoming-Maintenance': 'false',
        'Server': 'nginx',
        'Vary': 'origin,access-control-request-method,access-control-request-headers',
        'Cache-Control': 'no-cache, no-store, private',
        'Strict-Transport-Security': 'max-age=63072000; includeSubdomains; preload',
        'Authenticated-As': authenticatedAs,
        'Is-Under-Maintenance': 'false',
        'X-Cache': 'Miss from cloudfront',
        'Via': '1.1 101faeb149b23d8a2ab2e8bae2efec18.cloudfront.net (CloudFront)',
        'X-Amz-Cf-Pop': 'YTO50-P1',
        'Alt-Svc': 'h3=":443"; ma=86400',
        'X-Amz-Cf-Id': 'pcHAb4B7O146UTuL7HgtvsWnxw3rQjKtgi0mzB9E5YV8SnTyC7JFtw=='
    });

    next();
});

  // Serve a `public` folder for statically-hosted assets (downloaded from ASSET_BASE)
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const PUBLIC_DIR = path.join(__dirname, 'public');
  const ASSET_BASE = process.env.ASSET_BASE || 'http://tarobi-dev-test.com';

  // ensure public dir exists
  fs.mkdirSync(PUBLIC_DIR, { recursive: true });

  // Serve static files from `public` (this will satisfy asset requests)
  app.use(express.static(PUBLIC_DIR));

  // On-demand proxy: fetch assets only from ASSET_BASE. Save to public/ and serve.
  const ALTERNATE_BASES = [];

  async function fetchAndSaveAsset(relPath) {
    const cleanRel = relPath.replace(/^\//, '');
    const destPath = path.join(PUBLIC_DIR, cleanRel);
    const destDir = path.dirname(destPath);
    fs.mkdirSync(destDir, { recursive: true });

    const url = ASSET_BASE.replace(/\/$/, '') + '/' + cleanRel;
    try {
      const res = await fetch(url);
      if (!res.ok) return { ok: false, tried: [url] };
      const ct = res.headers.get('content-type') || '';
      if (/application\/javascript|text\//i.test(ct) || url.endsWith('.js') || url.endsWith('.yml') || ct.startsWith('text/')) {
        const text = await res.text();
        fs.writeFileSync(destPath, text, 'utf8');
      } else {
        const ab = await res.arrayBuffer();
        fs.writeFileSync(destPath, Buffer.from(ab));
      }
      return { ok: true, path: destPath, url };
    } catch (e) {
      return { ok: false, tried: [url], error: e && e.message ? e.message : e };
    }
  }

  // Generic handler for asset paths that might be missing
  app.get(['/asset/*', '/b804569e/*', '/fonts/*'], async (req, res, next) => {
    const rel = req.path;
    const fileOnDisk = path.join(PUBLIC_DIR, rel.replace(/^\//, ''));
    if (fs.existsSync(fileOnDisk)) return res.sendFile(fileOnDisk);

    try {
      const result = await fetchAndSaveAsset(rel);
      if (result.ok) return res.sendFile(result.path);
      // if fetch failed, fall back to placeholder behavior
      // small placeholders depending on extension
      if (rel.endsWith('.js')) {
        res.type('application/javascript');
        return res.status(404).send("// placeholder: asset not available\n");
      }
      if (rel.endsWith('.webp') || rel.endsWith('.png')) {
        res.type(rel.endsWith('.png') ? 'image/png' : 'image/webp');
        return res.send(Buffer.from(''));
      }
      if (rel.endsWith('.woff2')) {
        res.type('font/woff2');
        return res.send(Buffer.from(''));
      }
      // let static handler or next middleware deal with it
      return res.status(404).send('Not found');
    } catch (e) {
      return next(e);
    }
  });

  // List of assets to fetch from ASSET_BASE and save under `public` with same path
  const ASSETS_TO_FETCH = [
  ];

  // Additional full-URL assets requested (fakers.com)
  ASSETS_TO_FETCH.push(
  );

  async function downloadAssets() {
    console.log('Downloading assets from', ASSET_BASE);
    for (const assetPath of ASSETS_TO_FETCH) {
      try {
        let urlStr;
        let destRel;
        if (/^https?:\/\//i.test(assetPath)) {
          // full URL provided
          urlStr = assetPath;
          try {
            destRel = new URL(assetPath).pathname;
          } catch (e) {
            destRel = assetPath.replace(/^https?:\/\//i, '').replace(/[:\\?\*<>|"\\]/g, '_');
          }
        } else {
          urlStr = ASSET_BASE.replace(/\/$/, '') + assetPath;
          destRel = assetPath;
        }

        const destPath = path.join(PUBLIC_DIR, destRel.replace(/^\//, ''));
        const destDir = path.dirname(destPath);
        fs.mkdirSync(destDir, { recursive: true });

        const res = await fetch(urlStr);
        if (!res.ok) {
          console.warn('Failed to fetch', urlStr, 'status', res.status);
          continue;
        }

        // decide binary vs text by content-type or extension
        const ct = res.headers.get('content-type') || '';
        if (/application\/javascript|text\//i.test(ct) || urlStr.endsWith('.js') || urlStr.endsWith('.yml')) {
          const text = await res.text();
          fs.writeFileSync(destPath, text, 'utf8');
        } else {
          const ab = await res.arrayBuffer();
          fs.writeFileSync(destPath, Buffer.from(ab));
        }
        console.log('Saved', urlStr, '->', destPath);
      } catch (e) {
        console.warn('Error downloading asset', assetPath, e && e.message ? e.message : e);
      }
    }
  }

const PORT = process.env.PORT || 80;
const HTTPS_PORT = process.env.HTTPS_PORT || 443;


// Email verification codes storage
// key: `${purpose}:${email}` -> { code, expiresAt }
const emailVerificationCodes = new Map();
const EMAIL_CODE_LENGTH = 6;
const EMAIL_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function generateVerificationCode() {
  // 6 digit numeric code
  return Math.floor(100000 + Math.random() * 900000).toString();
}

app.use((req, res, next) => {
    console.log(`Request Method: ${req.method}`);
    console.log(`Request URL: ${req.originalUrl}`);
  
    if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
      console.log("Request Body:", req.body);
    }
  
    next();
});

// OAuth verification endpoints used by the frontend bundles
// GET /oauth/verify/:type/state?userToken=...
app.get('/api/oauth/verify/:type/state', (req, res) => {
  const { type } = req.params;
  const { userToken } = req.query;

  // Simple mock verification state
  const verificationState = {
    type,
    isVerified: true,
    serviceId: 1234,
    // echo userToken for easy debugging in client
    userToken: userToken || "yes",
  };

  return res.json(verificationState);
});

app.get('/api/explore/teams/featured', (req, res) => {
  return res.json({"teams":[{"id":"MlWr8KR6","name":"league of legends friends","description":null,"bannerImages":{"10200":{"sm":null,"md":null,"lg":null}},"memberCount":1,"games":[10200],"createdAt":"2022-03-17T17:33:09.821Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/6115e7574503ba32dc476f13939674c2-Large.png?w=450&h=450","homeBannerImageSm":null,"homeBannerImageMd":null,"homeBannerImageLg":null,"isVerified":false,"isPro":false,"baseGroup":{"id":"l3GMMV9d","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"MlWr8KR6","gameId":null,"visibilityTeamRoleId":211624,"membershipTeamRoleId":211624,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:33:09.924499+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"rEwdGWjV","name":"bobby lobby roblox","description":null,"bannerImages":{"220044":{"sm":null,"md":null,"lg":null}},"memberCount":1,"games":[220044],"createdAt":"2022-03-17T17:35:07.742Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/6115e7574503ba32dc476f13939674c2-Large.png?w=450&h=450","homeBannerImageSm":null,"homeBannerImageMd":null,"homeBannerImageLg":null,"isVerified":false,"isPro":false,"baseGroup":{"id":"WDJ88Jbz","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"rEwdGWjV","gameId":null,"visibilityTeamRoleId":211627,"membershipTeamRoleId":211627,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:35:07.830684+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"blPGYvRZ","name":"test test test test","description":null,"bannerImages":{},"memberCount":1,"games":[],"createdAt":"2022-03-17T17:36:37.297Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/93ad6069a0ad222f3bdc24869d5f6a3f-Large.png?w=450&h=450","homeBannerImageSm":null,"homeBannerImageMd":null,"homeBannerImageLg":null,"isVerified":true,"isPro":true,"baseGroup":{"id":"4DrVVXMD","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"blPGYvRZ","gameId":null,"visibilityTeamRoleId":211633,"membershipTeamRoleId":211633,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:36:37.396573+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"JjMom7lL","name":"bobby lobby","description":null,"bannerImages":{"10100":{"sm":null,"md":null,"lg":null},"10200":{"sm":null,"md":null,"lg":null},"10500":{"sm":null,"md":null,"lg":null},"102000":{"sm":null,"md":null,"lg":null},"323074":{"sm":null,"md":null,"lg":null},"462074":{"sm":null,"md":null,"lg":null}},"memberCount":1,"games":[323074,462074,10100,102000,10200,10500],"createdAt":"2022-03-17T17:37:21.169Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/b847f97304c48ead158cb3b3b4a20b66-Large.png?w=450&h=450","homeBannerImageSm":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageMd":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageLg":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","isVerified":false,"isPro":false,"baseGroup":{"id":"MDAPPjW3","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"JjMom7lL","gameId":null,"visibilityTeamRoleId":211636,"membershipTeamRoleId":211636,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:37:21.256597+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"kj76WyE9","name":"avid movie watchers","description":"Dark Knight > Batman Begins > Dark Knight Rises","bannerImages":{},"memberCount":1,"games":[],"createdAt":"2022-03-17T17:39:10.370Z","isPublic":false,"profilePicture":null,"homeBannerImageSm":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageMd":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageLg":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","isVerified":false,"isPro":false,"baseGroup":{"id":"G3pnnXZd","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"kj76WyE9","gameId":null,"visibilityTeamRoleId":211642,"membershipTeamRoleId":211642,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:39:10.451539+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"XjB372Re","name":"genshin friends","description":"DAE genshin impact???","bannerImages":{"462074":{"sm":null,"md":null,"lg":null}},"memberCount":1,"games":[462074],"createdAt":"2022-03-17T17:39:54.023Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/93ad6069a0ad222f3bdc24869d5f6a3f-Large.png?w=450&h=450","homeBannerImageSm":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageMd":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageLg":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","isVerified":false,"isPro":false,"baseGroup":{"id":"rD488baD","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"XjB372Re","gameId":null,"visibilityTeamRoleId":211645,"membershipTeamRoleId":211645,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:39:54.109815+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"WloBJ0Rp","name":"friendly friends","description":"we welcome everyone here","bannerImages":{"101400":{"sm":null,"md":null,"lg":null},"111800":{"sm":null,"md":null,"lg":null},"475074":{"sm":null,"md":null,"lg":null}},"memberCount":1,"games":[101400,475074,111800],"createdAt":"2022-03-17T17:40:52.950Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/b847f97304c48ead158cb3b3b4a20b66-Large.png?w=450&h=450","homeBannerImageSm":null,"homeBannerImageMd":null,"homeBannerImageLg":null,"isVerified":false,"isPro":false,"baseGroup":{"id":"N3Exxk6z","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"WloBJ0Rp","gameId":null,"visibilityTeamRoleId":211648,"membershipTeamRoleId":211648,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:40:53.038883+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"wlV5G3R8","name":"music discussion 123","description":null,"bannerImages":{"102000":{"sm":null,"md":null,"lg":null}},"memberCount":1,"games":[102000],"createdAt":"2022-03-17T17:41:39.824Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/6115e7574503ba32dc476f13939674c2-Large.png?w=450&h=450","homeBannerImageSm":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/b847f97304c48ead158cb3b3b4a20b66-Hero.png?w=337&h=600","homeBannerImageMd":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/b847f97304c48ead158cb3b3b4a20b66-Hero.png?w=337&h=600","homeBannerImageLg":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/b847f97304c48ead158cb3b3b4a20b66-Hero.png?w=337&h=600","isVerified":false,"isPro":false,"baseGroup":{"id":"1dgVV4rD","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"wlV5G3R8","gameId":null,"visibilityTeamRoleId":211651,"membershipTeamRoleId":211651,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:41:39.90932+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"rRpogDjy","name":"my first server","description":null,"bannerImages":{"10900":{"sm":null,"md":null,"lg":null},"101700":{"sm":null,"md":null,"lg":null},"221074":{"sm":null,"md":null,"lg":null},"281074":{"sm":null,"md":null,"lg":null},"475074":{"sm":null,"md":null,"lg":null}},"memberCount":1,"games":[10900,281074,475074,221074,101700],"createdAt":"2022-03-17T17:42:18.717Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/93ad6069a0ad222f3bdc24869d5f6a3f-Large.png?w=450&h=450","homeBannerImageSm":null,"homeBannerImageMd":null,"homeBannerImageLg":null,"isVerified":false,"isPro":false,"baseGroup":{"id":"RdQGGgK3","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"rRpogDjy","gameId":null,"visibilityTeamRoleId":211654,"membershipTeamRoleId":211654,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:42:18.809684+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"gRGvdpjK","name":"animal crossing best game ever","description":"For the animal crossing fiends!!","bannerImages":{"421074":{"sm":null,"md":null,"lg":null}},"memberCount":1,"games":[421074],"createdAt":"2022-03-17T17:42:47.950Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/b847f97304c48ead158cb3b3b4a20b66-Large.png?w=450&h=450","homeBannerImageSm":null,"homeBannerImageMd":null,"homeBannerImageLg":null,"isVerified":false,"isPro":false,"baseGroup":{"id":"5zP119K3","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"gRGvdpjK","gameId":null,"visibilityTeamRoleId":211657,"membershipTeamRoleId":211657,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:42:48.083367+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"dlOpG5Eq","name":"mcu discussion","description":null,"bannerImages":{},"memberCount":1,"games":[],"createdAt":"2022-03-17T17:46:21.033Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/902852d6de00a7c3be3ef38f22431b25-Large.png?w=450&h=450","homeBannerImageSm":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageMd":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageLg":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","isVerified":false,"isPro":false,"baseGroup":{"id":"Xdekkgn3","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"dlOpG5Eq","gameId":null,"visibilityTeamRoleId":211660,"membershipTeamRoleId":211660,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:46:21.119838+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"ARmn9JlJ","name":"spiderman","description":null,"bannerImages":{},"memberCount":1,"games":[],"createdAt":"2022-03-17T17:47:06.268Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/902852d6de00a7c3be3ef38f22431b25-Large.png?w=450&h=450","homeBannerImageSm":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageMd":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageLg":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","isVerified":false,"isPro":false,"baseGroup":{"id":"PD7BBaM3","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"ARmn9JlJ","gameId":null,"visibilityTeamRoleId":211663,"membershipTeamRoleId":211663,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:47:06.355086+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"GjkLvvRD","name":"spiderpig","description":"does whatever a spiderpig does","bannerImages":{},"memberCount":1,"games":[],"createdAt":"2022-03-17T17:47:44.680Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/b847f97304c48ead158cb3b3b4a20b66-Large.png?w=450&h=450","homeBannerImageSm":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageMd":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageLg":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","isVerified":false,"isPro":false,"baseGroup":{"id":"Q3mqq7Q3","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"GjkLvvRD","gameId":null,"visibilityTeamRoleId":211666,"membershipTeamRoleId":211666,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:47:44.788225+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"MldAP0EQ","name":"Gil la Gil","description":null,"bannerImages":{},"memberCount":3,"games":[],"createdAt":"2022-03-17T17:48:50.509Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/6115e7574503ba32dc476f13939674c2-Large.png?w=450&h=450","homeBannerImageSm":null,"homeBannerImageMd":null,"homeBannerImageLg":null,"isVerified":false,"isPro":false,"baseGroup":{"id":"WD577amz","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"MldAP0EQ","gameId":null,"visibilityTeamRoleId":211669,"membershipTeamRoleId":211669,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:48:50.595059+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]},{"id":"1ED0xaEk","name":"Generation Gil","description":null,"bannerImages":{"10500":{"sm":null,"md":null,"lg":null}},"memberCount":4,"games":[10500],"createdAt":"2022-03-17T17:49:07.448Z","isPublic":false,"profilePicture":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamAvatar/6115e7574503ba32dc476f13939674c2-Large.png?w=450&h=450","homeBannerImageSm":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageMd":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","homeBannerImageLg":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/TeamBanner/902852d6de00a7c3be3ef38f22431b25-Hero.png?w=1067&h=600","isVerified":false,"isPro":false,"baseGroup":{"id":"QzR99O5d","name":"Server home","description":null,"priority":null,"type":"team","avatar":null,"banner":null,"teamId":"1ED0xaEk","gameId":null,"visibilityTeamRoleId":211672,"membershipTeamRoleId":211672,"isBase":true,"additionalGameInfo":{},"createdBy":null,"createdAt":"2022-03-17T17:49:07.533223+00:00","updatedBy":null,"updatedAt":null,"deletedAt":null,"isPublic":true,"customReactionId":null,"archivedAt":null,"archivedBy":null},"flair":[{"id":3}]}]});
});

app.get('/api/explore/bots/featured', (req, res) => {
  return res.json({"bots":[{"id":"2901bff3-8664-4929-8a51-6f7b10ffb9fd","name":"Bot 2","description":"hi I'm a bot","banner":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/UserBanner/77c82f69c3da14afa1cf557b97c472d6-Hero.png?w=400&h=600","tags":null,"teamId":"1ED0xaEk","iconUrl":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/UserAvatar/97819068a0be933f129fbee5937c0ebd-Large.webp?w=450&h=450"},{"id":"8952a48d-ec42-4949-974e-ccb6b55c5ea6","name":"Bot 3","description":"hi I'm a bot","banner":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/UserBanner/5dc6a042988ac0304895cf91c59524ea-Hero.png?w=400&h=600","tags":null,"teamId":"1ED0xaEk","iconUrl":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/UserAvatar/97819068a0be933f129fbee5937c0ebd-Large.webp?w=450&h=450"},{"id":"af92ffca-467f-459b-ab4c-c1410a64cd8a","name":"Bot 7","description":"hi I'm a bot with a really long description! hi I'm a bot with a really long description! hi I'm a bot with a really long description! hi I'm a bot with a really long description! hi I'm a bot with a really long description! hi I'm a bot with a really long description!","banner":null,"tags":[{"id":3,"name":"multipurpose","type":"bot"},{"id":1,"name":"moderation","type":"bot"},{"id":7,"name":"economy","type":"bot"}],"teamId":"1ED0xaEk","iconUrl":null},{"id":"ca7fefa2-a3e8-484d-9feb-0b3534d3a552","name":"External Test Bot","description":"testing some external bot stuff","banner":null,"tags":null,"teamId":"QR4rvdEP","iconUrl":null},{"id":"ac098650-a4bc-4ba5-b00e-57d12bcb65c6","name":"Bot 6","description":"hi I'm a bot","banner":null,"tags":[{"id":2,"name":"fun","type":"bot"},{"id":3,"name":"multipurpose","type":"bot"},{"id":6,"name":"social","type":"bot"}],"teamId":"1ED0xaEk","iconUrl":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/UserAvatar/87167fe0e525cd2844bf8f8d6763923d-Large.webp?w=450&h=450"},{"id":"f22ea3b1-1e22-4873-a334-924b8cfb50be","name":"BOT!!!!!","description":"","banner":null,"tags":null,"teamId":"0jbw2YRq","iconUrl":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/UserAvatar/b2d318b5ecfb252332327ca4cab994a5-Large.png?w=450&h=450"},{"id":"be1bf6d7-9fc3-4f6c-8f0e-fe40353803b7","name":"Bot 1","description":"hi I'm a bot!","banner":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/UserBanner/5dc6a042988ac0304895cf91c59524ea-Hero.png?w=400&h=600","tags":[{"id":1,"name":"moderation","type":"bot"},{"id":4,"name":"utility","type":"bot"},{"id":3,"name":"multipurpose","type":"bot"}],"teamId":"1ED0xaEk","iconUrl":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/UserAvatar/87167fe0e525cd2844bf8f8d6763923d-Large.webp?w=450&h=450"},{"id":"d7bd95be-cf18-4e82-b811-c159bf45812d","name":"Bot 5","description":"hi I'm a bot","banner":null,"tags":[{"id":2,"name":"fun","type":"bot"},{"id":5,"name":"game","type":"bot"},{"id":6,"name":"social","type":"bot"}],"teamId":"1ED0xaEk","iconUrl":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/UserAvatar/97819068a0be933f129fbee5937c0ebd-Large.webp?w=450&h=450"},{"id":"86a06bfa-307a-44bf-a20f-6dca9ed61973","name":"Overseer","description":"Guilded implementation of the Scryfall API bot. Check for cards by typing [[card name]]","banner":null,"tags":[{"id":2,"name":"fun","type":"bot"},{"id":5,"name":"game","type":"bot"}],"teamId":"JjJnrAjk","iconUrl":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/UserAvatar/4e47d00ae44309c543ee3610068b8c7e-Large.webp?w=450&h=450&ia=1"},{"id":"68ece37b-4a7a-4bb7-91eb-d33cb9f6bf8a","name":"Bot 4","description":"hi I'm a bot","banner":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/UserBanner/77c82f69c3da14afa1cf557b97c472d6-Hero.png?w=400&h=600","tags":[{"id":6,"name":"social","type":"bot"}],"teamId":"1ED0xaEk","iconUrl":"https://s3-us-west-2.amazonaws.com/www.tarobi-dev-test.com/UserAvatar/87167fe0e525cd2844bf8f8d6763923d-Large.webp?w=450&h=450"}]});
});

// GET /oauth/verify/:type/auth_params?userToken=...&useEmulatedOAuth=true
app.get('/api/oauth/verify/:type/auth_params', (req, res) => {
  const { type } = req.params;
  const { userToken, useEmulatedOAuth } = req.query;

  // generate a code challenge and an auth endpoint that includes a prefix
  const rand = crypto.randomBytes(6).toString('hex');
  const codeChallenge = crypto.randomBytes(16).toString('base64url');
  const prefix = `oauth-verify-${rand}`;

  // Point authEndpoint to localhost (HTTPS port) with a prefix query param
  const authEndpoint = `https://localhost:${HTTPS_PORT}/oauth/pretend?prefix=${encodeURIComponent(prefix)}`;

  return res.json({"codeChallenge":"I3GYo5Giokf_XE50_hZHqF0ZDfD1CAb6vFE2iNhWJM0","authEndpoint":"https://apis.sitetest1.robloxlabs.com/oauth/v1/authorize"});
});

// GET /oauth/login/roblox/auth_params?useEmulatedOAuth=true
app.get('/api/oauth/login/roblox/auth_params', (req, res) => {
  const { useEmulatedOAuth } = req.query;
  const rand = crypto.randomBytes(6).toString('hex');
  const codeChallenge = crypto.randomBytes(16).toString('base64url');
  const prefix = `roblox-login-${rand}`;
  const authEndpoint = `https://localhost:${HTTPS_PORT}/oauth/pretend?prefix=${encodeURIComponent(prefix)}`;

  return res.json({"codeChallenge":"I3GYo5Giokf_XE50_hZHqF0ZDfD1CAb6vFE2iNhWJM0","authEndpoint":"https://apis.sitetest1.robloxlabs.com/oauth/v1/authorize"});
});

function id(prefix = "id_") {
	return prefix + crypto.randomBytes(6).toString("hex");
}

function authMiddleware(req, res, next) {
	const auth = req.get("authorization") || "";
	const m = auth.match(/^Bearer (.+)$/i);
	if (!m) return res.status(401).json({ error: "Missing token" });
	const token = m[1];
	const userId = tokens.get(token);
	if (!userId) return res.status(401).json({ error: "Invalid token" });
	req.user = users.get(userId);
	next();
}

app.post("/api/translations", (req, res) => {
	res.json({});
});

app.get("/", (req, res) => {
	res.type("text/html");
	res.sendFile(path.join(__dirname, "index.html"));
});


// Auth: simple login that returns a token and creates a user if needed
app.post("/auth/login", (req, res) => {
	const { username } = req.body || {};
	if (!username) return res.status(400).json({ error: "username required" });

	// find or create
	let user = Array.from(users.values()).find((u) => u.username === username);
	if (!user) {
		const uid = id("u_");
		user = { id: uid, username };
		users.set(uid, user);
	}

	const token = crypto.randomBytes(16).toString("hex");
	tokens.set(token, user.id);

	res.json({ token, user });
});

// Accept both `/login` and `/api/login` (frontend uses `/login`, some examples use `/api/login`)
app.post(["/login", "/api/login"], (req, res) => {
  const { email, username, password, getMe, mfaToken, mfaRecoveryCode } = req.body || {};

  // Prefer explicit username, then email-derived username
  let uname = username;
  if (!uname && email) uname = String(email).split('@')[0];

  if (!uname) return res.status(400).json({ error: 'username or email required' });

  // find or create user
  let user = Array.from(users.values()).find((u) => u.username === uname || u.emailAddress === email);
  if (!user) {
    const uid = id("u_");
    user = { id: uid, username: uname };
    if (email) user.emailAddress = email;
    users.set(uid, user);
  }

  const token = crypto.randomBytes(16).toString("hex");
  tokens.set(token, user.id);
  res.set({'Authenticated-As': "string"})

  const resp = { token };
  if (getMe) resp.user = user;

  return res.json({
    "hasDesktopApp": true,
    "user": {
        "aboutInfo": {
            "tagLine": "Wassup"
        },
        "aliases": [
            {
                "additionalInfo": {
                },
                "alias": "TotallyKev",
                "createdAt": "2020-11-29T18:45:16.713478+00:00",
                "discriminator": null,
                "editedAt": "2020-11-29T18:45:16.713478+00:00",
                "gameId": 459074,
                "name": "TotallyKev",
                "playerInfo": null,
                "socialLinkHandle": null,
                "socialLinkSource": null,
                "userId": "ZdNgMeGm"
            },
            {
                "additionalInfo": {
                },
                "alias": "TotallyNotKev",
                "createdAt": "2020-11-29T18:44:36.026303+00:00",
                "discriminator": null,
                "editedAt": "2020-11-29T18:44:36.026303+00:00",
                "gameId": 390074,
                "name": "TotallyNotKev",
                "playerInfo": null,
                "socialLinkHandle": null,
                "socialLinkSource": null,
                "userId": "ZdNgMeGm"
            }
        ],
        "email": null,
        "id": "ZdNgMeGm",
        "joinDate": "2020-11-29T18:04:57.532Z",
        "lastOnline": "2020-12-11T02:01:18.547Z",
        "moderationStatus": null,
        
    "userPresenceStatus": 1,
        "name": "NotKev",
        "profileBannerBlur": null,
        "profileBannerLg": null,
        "profileBannerSm": null,
        "profilePicture": null,
        "profilePictureBlur": null,
        "profilePictureLg": null,
        "profilePictureSm": null,
        "serviceEmail": null,
        "steamId": null,
        "subdomain": null,
        "userStatus": {
            "content": {
                "document": {
                    "data": {
                    },
                    "nodes": [
                        {
                            "data": {
                            },
                            "nodes": [
                                {
                                    "leaves": [
                                        {
                                            "marks": [
                                            ],
                                            "object": "leaf",
                                            "text": "this looks like a rainbow ngl"
                                        }
                                    ],
                                    "object": "text"
                                }
                            ],
                            "object": "block",
                            "type": "paragraph"
                        }
                    ],
                    "object": "document"
                },
                "object": "value"
            },
            "customReaction": {
                "apng": null,
                "id": 90002276,
                "name": "rainbow_flag",
                "png": null,
                "webp": null
            },
            "customReactionId": 90002276
        }
    }
}
);
});

// Users
app.get("/users/:id", authMiddleware, (req, res) => {
	const u = users.get(req.params.id);
	if (!u) return res.status(404).json({ error: "User not found" });
	res.json(u);
});

// Fakers.com compatibility endpoints
// GET /api/users/:userId/channels?maxItems=25&useEnhancedPagination=false
app.get('/api/users/:userId/channels', (req, res) => {
  const { userId } = req.params;
  const maxItems = Math.min(parseInt(req.query.maxItems || '25', 10) || 25, 1000);
  const useEnhancedPagination = String(req.query.useEnhancedPagination || 'false') === 'true';

  // Return a small, deterministic set of channels for the user
  const sampleChannels = [];
  for (let i = 0; i < Math.min(6, maxItems); i++) {
    sampleChannels.push({
      id: `ch_${userId}_${i}`,
      name: `Channel ${i + 1}`,
      teamId: `t_${Math.floor(i/3)}`,
      type: 'text',
      isArchived: false,
      createdAt: Date.now() - (i * 1000 * 60)
    });
  }

  return res.json({ channels: sampleChannels, pagination: { maxItems, useEnhancedPagination } });
});

// Guilds
app.get("/guilds", authMiddleware, (req, res) => {
	res.json(Array.from(guilds.values()));
});

app.post("/guilds", authMiddleware, (req, res) => {
	const { name } = req.body || {};
	if (!name) return res.status(400).json({ error: "name required" });
	const gid = id("g_");
	const guild = { id: gid, name, ownerId: req.user.id, members: [req.user.id] };
	guilds.set(gid, guild);
	res.status(201).json(guild);
});

app.get("/guilds/:id", authMiddleware, (req, res) => {
	const g = guilds.get(req.params.id);
	if (!g) return res.status(404).json({ error: "Guild not found" });
	res.json(g);
});

// Channels
app.get("/guilds/:id/channels", authMiddleware, (req, res) => {
	const gid = req.params.id;
	const chs = Array.from(channels.values()).filter((c) => c.guildId === gid);
	res.json(chs);
});

app.post("/guilds/:id/channels", authMiddleware, (req, res) => {
	const gid = req.params.id;
	const guild = guilds.get(gid);
	if (!guild) return res.status(404).json({ error: "Guild not found" });
	const { name, type = "text" } = req.body || {};
	if (!name) return res.status(400).json({ error: "name required" });
	const cid = id("c_");
	const channel = { id: cid, guildId: gid, name, type };
	channels.set(cid, channel);
	res.status(201).json(channel);
});

// Messages
app.get("/channels/:id/messages", authMiddleware, (req, res) => {
	const cid = req.params.id;
	const msgs = (messages.get(cid) || []).slice(-100);
	res.json(msgs);
});

app.post("/channels/:id/messages", authMiddleware, (req, res) => {
	const cid = req.params.id;
	const channel = channels.get(cid);
	if (!channel) return res.status(404).json({ error: "Channel not found" });
	const { content } = req.body || {};
	if (!content) return res.status(400).json({ error: "content required" });
	const mid = id("m_");
	const msg = { id: mid, channelId: cid, authorId: req.user.id, content, timestamp: Date.now() };
	const arr = messages.get(cid) || [];
	arr.push(msg);
	messages.set(cid, arr);
	res.status(201).json(msg);
});

// Common aliases and extra endpoints matching /v1-style APIs
app.get("/users/me", authMiddleware, (req, res) => {
 	res.json(req.user);
});
app.put('/api/users/me/ping', (req, res) => {
    // The bundle needs the user object in the ping response to know it's still logged in
    res.json({
        user: {
            id: "ZdNgMeGm",
            name: "ZdNgMeGm",
            status: "online",
            // Helper to prevent undefined errors if these fields are missing
            createdAt: new Date().toISOString() 
        },
        pingIntervalMs: 30000 
    });
});

app.get("/v1/users/:id", authMiddleware, (req, res) => {
 	const u = users.get(req.params.id);
 	if (!u) return res.status(404).json({ error: "User not found" });
 	res.json(u);
});

app.get("/v1/users/me", authMiddleware, (req, res) => {
 	res.json(req.user);
});

// GET /api/users/me/teams/unread -> returns unread info per team
app.get('/api/users/me/teams/unread', (req, res) => {
  // Build a simple unread info map keyed by teamId
  const unread = {};
  // Use existing guilds map as fake teams if present
  const teamIds = Array.from(guilds.keys()).slice(0, 5);
  if (teamIds.length === 0) {
    // provide a default team for local testing
    teamIds.push('t_default');
    guilds.set('t_default', { id: 't_default', name: 'Default Team' });
  }

  for (const tid of teamIds) {
    unread[tid] = { teamId: tid, unreadCount: Math.floor(Math.random() * 5), mentionCount: Math.floor(Math.random() * 2) };
  }

  return res.json({ teamUnreadInfo: unread });
});

// GET /api/users/me/teams/status -> returns status info for teams
app.get('/api/users/me/teams/status', (req, res) => {
  const teams = Array.from(guilds.values()).slice(0, 6).map((g) => ({
    teamId: g.id,
    status: 'active',
    numMembers: g.members ? g.members.length : (Math.floor(Math.random() * 50) + 1),
    lastUpdated: Date.now()
  }));

  // If no guilds exist, provide a default
  if (teams.length === 0) teams.push({ teamId: 't_default', status: 'active', numMembers: 1, lastUpdated: Date.now() });

  return res.json({ teams });
});

// GET /api/users/:userId/teams -> returns teams the user is a member of
app.get('/api/users/:userId/teams', (req, res) => {
  const { userId } = req.params;
  // scan guilds for membership; otherwise return a small default set
  const memberTeams = [];
  for (const g of guilds.values()) {
    if (g.members && g.members.includes(userId)) memberTeams.push(g);
  }

  if (memberTeams.length === 0) {
    // create a small set of fake teams for this user
    for (let i = 0; i < 3; i++) {
      const tid = `t_${userId}_${i}`;
      const team = { id: tid, name: `Team ${i + 1}`, subdomain: `team-${i + 1}`, numMembers: Math.floor(Math.random() * 20) + 1 };
      memberTeams.push(team);
    }
  }

  return res.json({ teams: memberTeams });
});

// GET /api/presenceV3?userId=ZdNgMeGm
app.get('/api/presenceV3', (req, res) => {
  const userId = req.query.userId || 'ZdNgMeGm';
  const now = Date.now();

  // Minimal realistic presence payload for the frontend to consume
  const presence = {
    userId,
    status: 'online',
    lastActive: now,
    devices: {
      desktop: { status: 'online', platform: 'desktop', lastActive: now },
      web: { status: 'online', platform: 'web', lastActive: now }
    },
    activities: [],
    version: 3
  };

  return res.json(presence);
});

// GET /me and /api/me — optional auth: return { user } (client may call with isLogin and skipTranslations)
app.get('/me', (req, res) => {
  const auth = req.get('authorization') || '';
  const m = auth.match(/^Bearer (.+)$/i);
  let userObj = null;
  if (m) {
    const token = m[1];
    const uid = tokens.get(token);
    if (uid) userObj = users.get(uid) || null;
  }
  // Respect query params for compatibility
  const isLogin = req.query.isLogin === 'true' || req.query.isLogin === true;
  const skipTranslations = req.query.skipTranslations === 'true' || req.query.skipTranslations === true;

  const resp = { user: userObj };
  if (!skipTranslations) resp.translations = {}; // frontend sometimes expects translations unless skipped
  if (isLogin) resp.isLogin = true;

  return res.json(resp);
});

app.get('/api/me', (req, res) => {
  // reuse the same logic as /me
  const auth = req.get('authorization') || '';
  const m = auth.match(/^Bearer (.+)$/i);
  let userObj = null;
  if (m) {
    const token = m[1];
    const uid = tokens.get(token);
    if (uid) userObj = users.get(uid) || null;
  }
  const isLogin = req.query.isLogin === 'true' || req.query.isLogin === true;
  const skipTranslations = req.query.skipTranslations === 'true' || req.query.skipTranslations === true;
  const resp = {};
  if (!skipTranslations) resp.translations = {};
  if (isLogin) resp.isLogin = true;
  return res.json(resp);
});

app.get("/channels/:id", authMiddleware, (req, res) => {
 	const c = channels.get(req.params.id);
 	if (!c) return res.status(404).json({ error: "Channel not found" });
 	res.json(c);
});

app.get("/v1/channels/:id/messages", authMiddleware, (req, res) => {
 	const cid = req.params.id;
 	const msgs = (messages.get(cid) || []).slice(-100);
 	res.json(msgs);
});

app.post("/v1/channels/:id/messages", authMiddleware, (req, res) => {
 	const cid = req.params.id;
 	const channel = channels.get(cid);
 	if (!channel) return res.status(404).json({ error: "Channel not found" });
 	const { content } = req.body || {};
 	if (!content) return res.status(400).json({ error: "content required" });
 	const mid = id("m_");
 	const msg = { id: mid, channelId: cid, authorId: req.user.id, content, timestamp: Date.now() };
 	const arr = messages.get(cid) || [];
 	arr.push(msg);
 	messages.set(cid, arr);
 	res.status(201).json(msg);
});

app.get("/v1/guilds", authMiddleware, (req, res) => {
 	res.json(Array.from(guilds.values()));
});

app.post("/v1/guilds", authMiddleware, (req, res) => {
 	const { name } = req.body || {};
 	if (!name) return res.status(400).json({ error: "name required" });
 	const gid = id("g_");
 	const guild = { id: gid, name, ownerId: req.user.id, members: [req.user.id] };
 	guilds.set(gid, guild);
 	res.status(201).json(guild);
});

app.get("/v1/guilds/:id", authMiddleware, (req, res) => {
 	const g = guilds.get(req.params.id);
 	if (!g) return res.status(404).json({ error: "Guild not found" });
 	res.json(g);
});

app.get("/v1/guilds/:id/channels", authMiddleware, (req, res) => {
 	const gid = req.params.id;
 	const chs = Array.from(channels.values()).filter((c) => c.guildId === gid);
 	res.json(chs);
});

app.post("/v1/guilds/:id/channels", authMiddleware, (req, res) => {
 	const gid = req.params.id;
 	const guild = guilds.get(gid);
 	if (!guild) return res.status(404).json({ error: "Guild not found" });
 	const { name, type = "text" } = req.body || {};
 	if (!name) return res.status(400).json({ error: "name required" });
 	const cid = id("c_");
 	const channel = { id: cid, guildId: gid, name, type };
 	channels.set(cid, channel);
 	res.status(201).json(channel);
});

app.get("/api/oauth/login/roblox/auth_params", (req, res) => {
	res.json({"codeChallenge":"I3GYo5Giokf_XE50_hZHqF0ZDfD1CAb6vFE2iNhWJM0","authEndpoint":"https://apis.sitetest1.robloxlabs.com/oauth/v1/authorize"});
});

// Health
app.get("/status", (req, res) => res.json({ ok: true }));

// POST /email/verificationCode/:purpose  -> { email }
app.post('/api/email/verificationCode/:purpose', (req, res) => {
  const purpose = req.params.purpose;
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: 'email required' });

  const code = generateVerificationCode();
  const key = `${purpose}:${email}`;
  const expiresAt = Date.now() + EMAIL_CODE_TTL_MS;
  emailVerificationCodes.set(key, { code, expiresAt });

  // In a real server we'd email the code; here we return a minimal response
  console.log(`Generated verification code for ${key}: ${code}`);
  res.status(200).json({ ok: true, expiresAt });
});

// POST /email/verificationCode/:purpose/redeem  -> { email, code }
app.post('/api/email/verificationCode/:purpose/redeem', (req, res) => {
  const purpose = req.params.purpose;
  const { email, code } = req.body || {};
  if (!email || !code) return res.status(400).json({ error: 'email and code required' });

  const key = `${purpose}:${email}`;
  const entry = emailVerificationCodes.get(key);
  if (!entry) return res.status(400).json({ error: 'invalid or expired code' });
  if (Date.now() > entry.expiresAt) {
    emailVerificationCodes.delete(key);
    return res.status(400).json({ error: 'code expired' });
  }
  if (entry.code !== String(code)) return res.status(400).json({ error: 'invalid code' });

  // Redeem successful: remove code
  emailVerificationCodes.delete(key);

  // Build a minimal userInfo response — real app will look up and merge user info
  const uid = id('u_');
  const userInfo = {
    id: uid,
    username: email.split('@')[0],
    emailAddress: email,
    hasClaimedAccount: true
  };

  res.status(200).json({ userInfo });
});

// Events API
// GET /api/data/event?stream=<id>&limit=50
app.get("/api/data/event", authMiddleware, (req, res) => {
	const stream = req.query.stream || "default";
	const limit = Math.min(parseInt(req.query.limit || "50", 10) || 50, 1000);
	const evs = (events.get(stream) || []).slice(-limit);
	res.json({ stream, events: evs });
});

// POST /api/data/event { stream, type, data } - allow anonymous POST/PUT (use token if present)
app.post("/api/data/event", (req, res) => {
	const { stream = "default", type, data } = req.body || {};
	if (!type) return res.status(400).json({ error: "type required" });
	const eid = id("e_");
	// optional authorId: derive from Bearer token if provided
	let authorId = null;
	const auth = req.get("authorization") || "";
	const m = auth.match(/^Bearer (.+)$/i);
	if (m) {
		const token = m[1];
		const uid = tokens.get(token);
		if (uid) authorId = uid;
	}
	const ev = { id: eid, stream, type, data: data || null, authorId, timestamp: Date.now() };
	const arr = events.get(stream) || [];
	arr.push(ev);
	events.set(stream, arr);
	res.status(201).json(ev);
});

// Aliases for desktop client which calls `/data/event` (sometimes with PUT)
app.get("/data/event", authMiddleware, (req, res) => {
	const stream = req.query.stream || "default";
	const limit = Math.min(parseInt(req.query.limit || "50", 10) || 50, 1000);
	const evs = (events.get(stream) || []).slice(-limit);
	res.json({ stream, events: evs });
});

app.post("/data/event", (req, res) => {
	const { stream = "default", type, data } = req.body || {};
	if (!type) return res.status(400).json({ error: "type required" });
	const eid = id("e_");
	let authorId = null;
	const auth = req.get("authorization") || "";
	const m = auth.match(/^Bearer (.+)$/i);
	if (m) {
		const token = m[1];
		const uid = tokens.get(token);
		if (uid) authorId = uid;
	}
	const ev = { id: eid, stream, type, data: data || null, authorId, timestamp: Date.now() };
	const arr = events.get(stream) || [];
	arr.push(ev);
	events.set(stream, arr);
	res.status(201).json(ev);
});

app.put("/api/data/event", (req, res) => {
	res.json({});
});

app.get("/AppBuilds/win/master.yml", (req, res) => {
    res.send(`version: 1.0.9329266-master
files:
  - url: Guilded-Tarobi Setup 1.0.9329266-master.exe
    sha512: VgXLx3vyp2HwTvnfAfnXenJwon2G0XW0/67NzrQSKIRBG2W3Lw+flf9L1XGWG2bOQ2V7718AaNFrpV9gEGHXWw==
    size: 88294040
path: Guilded-Tarobi Setup 1.0.9329266-master.exe
sha512: VgXLx3vyp2HwTvnfAfnXenJwon2G0XW0/67NzrQSKIRBG2W3Lw+flf9L1XGWG2bOQ2V7718AaNFrpV9gEGHXWw==
releaseDate: '2025-11-17T20:48:33.345Z'
`)
});

// Placeholder handlers for static assets requested by the desktop client
// These return minimal valid responses with appropriate Content-Type so requests succeed and are logged
app.get("/asset/Loader/LogoAnimation_2.webp", (req, res) => {
  res.type("image/webp");
  // tiny valid WebP header (minimal stub) - 2 bytes placeholder
  res.send(Buffer.from([0x52, 0x49]));
});

app.get([
  "/fonts/BuilderSans-Light.woff2",
  "/fonts/BuilderSans-Regular.woff2",
  "/fonts/BuilderSans-ExtraBold.woff2",
  "/fonts/BuilderSans-Bold.woff2",
  "/fonts/BuilderSans-Regular.woff",
  "/fonts/BuilderSans-Bold.woff",
  "/fonts/BuilderMono-Regular.woff2"
], (req, res) => {
  // Return an empty font file placeholder with correct type depending on extension
  const p = req.path.toLowerCase();
  if (p.endsWith('.woff2')) res.type('font/woff2');
  else if (p.endsWith('.woff')) res.type('font/woff');
  else res.type('application/octet-stream');
  res.send(Buffer.from(''));
});

// Download assets and then start HTTP server
try {
  await downloadAssets();
} catch (e) {
  console.warn('downloadAssets threw:', e && e.message ? e.message : e);
}

// Start HTTP server
const httpServer = app.listen(PORT, () => console.log(`Mock Guilded API running on http://localhost:${PORT}`));

// Log upgrade requests (websocket handshake) so logs include Request URL for /ws
httpServer.on('upgrade', (req, socket, head) => {
  try {
    console.log('Request Method: GET');
    console.log(`Request URL: ${req.url}`);
  } catch (e) {}
});

// Attach socket.io to the existing HTTP server on path `/ws` and allow EIO3 clients
const io = new SocketIOServer(httpServer, {
  path: '/ws',
  cors: { origin: '*' },
  allowEIO3: true
});

io.on('connection', (socket) => {

socket.emit("Ready", {
        user: { id: "ZdNgMeGm", username: "MockUser" },
        sessionId: crypto.randomUUID(),
        pingInterval: 30000
    });

    // Heartbeat: client should send "heartbeat"
    socket.on("heartbeat", (data) => {
        console.log(`Heartbeat from ${socket.userId}:`, data?.lastMessageId);
        // echo back optional ack
        socket.emit("HeartbeatAck", { time: Date.now() });
    });
    try {
        const q = socket.handshake.query || {};
        console.log('WS connected; query=', q);

        // 1. EXTRACT TOKEN
        // The bundle sends the token as 'jwt' in the query string
        let token = typeof q.jwt === 'string' ? q.jwt : (Array.isArray(q.jwt) ? q.jwt[0] : undefined);
        
        // 2. AUTHENTICATE
        let userId = null;
        if (token && token !== "undefined" && token !== "null") {
            userId = tokens.get(token);
        }

        const guildedClientId = typeof q.guildedClientId === 'string' ? q.guildedClientId : (Array.isArray(q.guildedClientId) ? q.guildedClientId[0] : undefined);
        const deviceType = typeof q.deviceType === 'string' ? q.deviceType : (Array.isArray(q.deviceType) ? q.deviceType[0] : undefined);

        console.log(`WS Auth Status: ${userId ? 'Authenticated as ' + userId : 'Unauthenticated'}`);


        // 4. JOIN USER ROOM
        // This allows you to emit events to specific users later (socket.to(`user:${uid}`))
        if (userId) {
            socket.join(`user:${userId}`);
        }

        // Keep existing logic for Roblox/OAuth prefixes
        const prefix = typeof q.prefix === 'string' ? q.prefix : (Array.isArray(q.prefix) ? q.prefix[0] : (q.prefix && q.prefix[0]) || '');
        if (prefix && (prefix.startsWith('roblox-login') || prefix.startsWith('oauth-verify'))) {
            const suffix = crypto.randomBytes(16).toString('hex');
            const roomId = `${prefix}${suffix}`;
            setTimeout(() => {
                socket.emit('message', 'roomId', { roomId });
                console.log('Sent roomId via socket.io', roomId);
            }, 100);
        }
    } catch (e) {
        console.warn('socket.io connection handler error', e && e.message ? e.message : e);
    }
});

// Try to start HTTPS server if PEM files are present
let httpsServer = null;
try {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const certPath = path.join(__dirname, "localhost+1.pem");
  const keyPath = path.join(__dirname, "localhost+1-key.pem");

  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    const options = {
      cert: fs.readFileSync(certPath, "utf8"),
      key: fs.readFileSync(keyPath, "utf8"),
    };
    httpsServer = https.createServer(options, app).listen(HTTPS_PORT, () => {
      console.log(`Mock Guilded API running on https://localhost:${HTTPS_PORT}`);
    });

    // Log upgrade requests on HTTPS server as well
    httpsServer.on('upgrade', (req, socket, head) => {
      try {
        console.log('Request Method: GET');
        console.log(`Request URL: ${req.url}`);
      } catch (e) {}
    });

    // Attach socket.io to the HTTPS server as well
    try {
      io.attach(httpsServer);
      console.log('Socket.IO attached to HTTPS server');
    } catch (e) {
      console.warn('Failed to attach Socket.IO to HTTPS server', e && e.message ? e.message : e);
    }
  } else {
    console.log("PEM files not found; HTTPS server not started. Place cert/key as localhost+1.pem and localhost+1-key.pem in the server folder.");
  }
} catch (e) {
  console.error("Failed to start HTTPS server:", e && e.message ? e.message : e);
}

