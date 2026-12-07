/**
 * The Capacitor config for the Operation Kit iPhone shell (obj 902334), built
 * from the build environment. Pure: capacitor.config.js and the tests call it.
 *
 * The shell does NOT bundle the web app. It opens the install's live site, the
 * same way the Home Screen web app does (obj 902333): it starts at
 * `/api/pwa/start` on that origin, which reopens the person's Cloudflare Access
 * and app sessions from the device's pass, or shows the same-origin "Connect
 * this app" page. Nothing here is a secret: the address and the bundle id are
 * public, and an Apple Team ID is never read here (it is a signing setting the
 * TestFlight job passes to xcodebuild).
 *
 * Build environment:
 *   OK_IOS_APP_URL          https origin of the install (no path), e.g. https://ok.example.com
 *   OK_IOS_EXTRA_NAV_HOSTS  optional, comma-separated exact hosts the app may open in place
 *                           instead of Safari (e.g. your-team.cloudflareaccess.com). No wildcards.
 */
'use strict'

const DEFAULT_APP_URL = 'https://operationkit.example.com'
const BUNDLE_ID = 'com.operationkit.app'
const APP_NAME = 'Operation Kit'
/** Same-origin start route of the Home Screen app (routes/home-screen-app.ts). */
const START_PATH = '/api/pwa/start'
/** Marker the web app (and the server, if it ever needs to) reads in navigator.userAgent. */
const USER_AGENT_MARKER = 'OKNativeShell/1 (iOS)'
/** Calm bg-canvas, light. The native side paints the dark one from the LaunchBackground colour. */
const CANVAS = '#ffffff'
const HOST_RE = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/

/** The install's origin. Throws on anything but a plain https origin (http only for localhost). */
function resolveAppOrigin(raw) {
  const value = String(raw == null ? '' : raw).trim() || DEFAULT_APP_URL
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`OK_IOS_APP_URL is not a URL: ${value}`)
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error(`OK_IOS_APP_URL must be https (got ${url.protocol}//${url.host})`)
  }
  if (url.username || url.password) throw new Error('OK_IOS_APP_URL must not carry a user name or password')
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('OK_IOS_APP_URL must be the origin only, with no path, query or fragment')
  }
  return url.origin
}

/** Exact hosts only. A wildcard would hand the native bridge to pages we do not run. */
function resolveExtraNavHosts(raw) {
  const hosts = String(raw == null ? '' : raw)
    .split(',')
    .map(h => h.trim().toLowerCase())
    .filter(Boolean)
  for (const h of hosts) {
    if (!HOST_RE.test(h)) throw new Error(`OK_IOS_EXTRA_NAV_HOSTS: not an exact host name: ${h}`)
  }
  return [...new Set(hosts)]
}

function shellConfig(env = process.env) {
  const origin = resolveAppOrigin(env.OK_IOS_APP_URL)
  const host = new URL(origin).hostname
  return {
    appId: BUNDLE_ID,
    appName: APP_NAME,
    webDir: 'www',
    appendUserAgent: USER_AGENT_MARKER,
    backgroundColor: CANVAS,
    server: {
      // The full start URL: Capacitor's appStartPath would also look for a LOCAL
      // file at that path, so the path rides on server.url instead.
      url: `${origin}${START_PATH}`,
      // Every page of the install opens in the app; any other host goes to Safari.
      allowNavigation: [host, ...resolveExtraNavHosts(env.OK_IOS_EXTRA_NAV_HOSTS).filter(h => h !== host)],
      // Offline or unreachable at launch: a local page with a Retry button.
      errorPath: 'offline.html',
    },
    ios: {
      // Edge to edge: the web app pads by env(safe-area-inset-*) itself (obj 902333).
      contentInset: 'never',
      scrollEnabled: true,
      preferredContentMode: 'mobile',
      limitsNavigationsToAppBoundDomains: false,
    },
    plugins: {
      SplashScreen: {
        // The Calm launch storyboard stays up until the first page paints.
        launchAutoHide: true,
        launchShowDuration: 800,
        launchFadeOutDuration: 200,
        backgroundColor: CANVAS,
        showSpinner: false,
      },
      PushNotifications: {
        presentationOptions: ['badge', 'sound', 'alert'],
      },
    },
  }
}

module.exports = {
  APP_NAME,
  BUNDLE_ID,
  DEFAULT_APP_URL,
  START_PATH,
  USER_AGENT_MARKER,
  resolveAppOrigin,
  resolveExtraNavHosts,
  shellConfig,
}
