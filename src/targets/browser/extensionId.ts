/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { createHash } from 'crypto';
import * as path from 'path';
import { FsPromises } from '../../ioc-extras';
import { BrowserTargetType } from './browserTargets';

/**
 * Chrome derives an extension ID by hashing a seed, taking the first 16 bytes
 * of the digest, and mapping each hex nibble onto the letters a-p.
 */
const digestToExtensionId = (digest: Buffer) =>
  [...digest.subarray(0, 16)]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')
    .replace(/[0-9a-f]/g, nibble => String.fromCharCode(97 + parseInt(nibble, 16)));

const extensionIdPattern = '[a-p]{32}';

/**
 * Computes the extension ID Chrome assigns to an extension declaring the given
 * `key` in its manifest. This is stable across machines and profiles.
 */
export const extensionIdFromManifestKey = (key: string) =>
  digestToExtensionId(createHash('sha256').update(Buffer.from(key, 'base64')).digest());

/**
 * Computes the extension ID Chrome assigns to an unpacked extension with no
 * manifest `key`, loaded from `extensionPath` as spelled. Chrome hashes the
 * absolute path:
 *
 * - on Windows, as UTF-16LE, after resolving `.`/`..` and forward slashes and
 *   upper-casing the drive letter. Letter case elsewhere, 8.3 short names and
 *   a trailing separator are kept as given, so the same folder spelled
 *   differently gets a different ID.
 * - elsewhere, as UTF-8 of the path with symlinks resolved; pass the result
 *   of `realpath` for `extensionPath`.
 *
 * Because the result depends on how whoever loaded the extension spelled the
 * path, it is a hint unless we loaded the extension ourselves.
 */
export const extensionIdFromPath = (
  extensionPath: string,
  platform: NodeJS.Platform = process.platform,
) => {
  if (platform !== 'win32') {
    return digestToExtensionId(
      createHash('sha256').update(Buffer.from(path.posix.resolve(extensionPath), 'utf8')).digest(),
    );
  }

  const trailingSeparator = /[\\/]$/.test(extensionPath) ? '\\' : '';
  const seed = path.win32
    .resolve(extensionPath)
    .replace(/^([a-z]):/, (_, drive: string) => `${drive.toUpperCase()}:`) + trailingSeparator;
  return digestToExtensionId(createHash('sha256').update(Buffer.from(seed, 'utf16le')).digest());
};

/** Where an extension's background code runs, from its manifest. */
export interface IExtensionBackground {
  /** URL path of the MV3 background service worker, like `/background.js`. */
  serviceWorker?: string;
  /** URL path of the MV2 background page. */
  page?: string;
}

/** What we know about an extension from its manifest on disk. */
export interface IExtensionManifestInfo {
  /** The ID from the manifest `key`, if it declares one. */
  keyId?: string;
  background?: IExtensionBackground;
  name?: unknown;
  version?: unknown;
}

const toUrlPath = (manifestPath: string) =>
  '/' + manifestPath.replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '');

/** Reads the parts of the extension's manifest we use. */
export async function readExtensionManifest(
  extensionPath: string,
  fs: FsPromises,
): Promise<IExtensionManifestInfo | undefined> {
  let manifest: {
    key?: unknown;
    name?: unknown;
    version?: unknown;
    background?: { service_worker?: unknown; page?: unknown; scripts?: unknown };
  };
  try {
    manifest = JSON.parse(await fs.readFile(path.join(extensionPath, 'manifest.json'), 'utf8'));
  } catch {
    return undefined;
  }

  const bg = manifest.background;
  let background: IExtensionBackground | undefined;
  if (typeof bg?.service_worker === 'string') {
    background = { serviceWorker: toUrlPath(bg.service_worker) };
  } else if (typeof bg?.page === 'string') {
    background = { page: toUrlPath(bg.page) };
  } else if (Array.isArray(bg?.scripts)) {
    background = { page: '/_generated_background_page.html' };
  }

  return {
    keyId: typeof manifest.key === 'string' && manifest.key
      ? extensionIdFromManifestKey(manifest.key)
      : undefined,
    background,
    name: manifest.name,
    version: manifest.version,
  };
}

/**
 * Whether a manifest the browser reports for a running extension is the one
 * on disk, as far as its identity goes.
 */
export const isSameExtensionManifest = (
  local: IExtensionManifestInfo,
  loaded: { name?: unknown; version?: unknown } | undefined,
) => !!loaded && loaded.name === local.name && loaded.version === local.version;

/**
 * Resolves the ID Chrome is expected to assign to the unpacked extension at
 * `extensionPath`: exact when the manifest declares a `key`, otherwise a hint
 * derived from the path (see {@link extensionIdFromPath}). Returns undefined
 * if the manifest can't be read.
 */
export async function resolveExpectedExtensionId(
  extensionPath: string,
  fs: FsPromises,
  platform: NodeJS.Platform = process.platform,
): Promise<{ id: string; exact: boolean } | undefined> {
  const manifest = await readExtensionManifest(extensionPath, fs);
  if (!manifest) {
    return undefined;
  }

  if (manifest.keyId) {
    return { id: manifest.keyId, exact: true };
  }

  let seedPath = extensionPath;
  if (platform !== 'win32') {
    try {
      seedPath = await fs.realpath(extensionPath);
    } catch {
      // use the path as given
    }
  }

  return { id: extensionIdFromPath(seedPath, platform), exact: false };
}

/**
 * Resolves a possibly-relative `extensionPath` the same way a launch `file` is
 * resolved: against the `webRoot`, else the workspace root.
 */
export const resolveExtensionPath = (config: {
  extensionPath?: string | null;
  webRoot?: string | null;
  rootPath?: string;
}) =>
  config.extensionPath
    ? path.resolve(config.webRoot || config.rootPath || '', config.extensionPath)
    : undefined;

/**
 * Name of the browser profile directory used when debugging the extension at
 * `extensionPath`. Keyed by the extension ID plus a hash of the path, since
 * unrelated extensions can declare the same manifest `key` (and thus the same
 * ID). Deliberately short: the profile prefixes IndexedDB's LevelDB paths,
 * which add ~106 characters for an extension origin — a profile base past
 * ~135 characters exceeds MAX_PATH on Windows and breaks the extension's
 * IndexedDB with "Internal error opening database".
 */
export const extensionProfileDirName = (extensionPath: string, extensionId?: string) => {
  const id = extensionId ?? extensionIdFromPath(extensionPath);
  const pathHash = createHash('sha256').update(extensionPath).digest('hex').slice(0, 8);
  return `js-debug-ext-${id.slice(0, 8)}-${pathHash}`;
};

/** Whether a directory name is one {@link extensionProfileDirName} produces. */
export const isExtensionProfileDirName = (name: string) =>
  /^js-debug-ext-[a-p]{8}-[0-9a-f]{8}$/.test(name);

/** Gets the extension ID from a `chrome-extension://` URL. */
export const extensionUrlId = (url: string) =>
  url.match(new RegExp(`^chrome-extension://(${extensionIdPattern})/`))?.[1];

/** Gets the regular expression source matching `chrome-extension://<id>/`. */
export const extensionOriginRegexSource = (id?: string) =>
  `chrome-extension:\\/\\/${id ?? extensionIdPattern}\\/`;

/** Whether the target is a service worker belonging to an extension. */
export const isExtensionServiceWorker = (t: { type: string; url: string }) =>
  t.type === BrowserTargetType.ServiceWorker && !!extensionUrlId(t.url);

/** Target types an extension's own code can run in. */
const extensionTargetTypes: ReadonlySet<string> = new Set([
  BrowserTargetType.ServiceWorker,
  BrowserTargetType.Page,
]);

const matchesBackground = (t: { type: string; url: string }, bg: IExtensionBackground) => {
  const urlPath = t.url.replace(new RegExp(`^${extensionOriginRegexSource()}`), '/');
  return t.type === BrowserTargetType.ServiceWorker
    ? urlPath === bg.serviceWorker
    : urlPath === bg.page;
};

/**
 * Builds a target filter that selects the background service worker or page of
 * the extension with the given ID.
 *
 * Browsers expose service workers for their own component extensions too, and
 * those can be reported before the extension under debug, so matching any
 * `chrome-extension://` target, or any running the same script name, would
 * attach to the wrong one. Only an ID known to be the extension's is safe.
 */
export const createExtensionTargetFilter = (
  extensionId: string,
): (t: { url: string; type: string }) => boolean =>
t => extensionTargetTypes.has(t.type) && extensionUrlId(t.url) === extensionId;

/**
 * Finds the running background targets, one per extension, that could belong
 * to the extension under debug when its computed ID is not among them: those
 * running a script at the manifest's background path. Several extensions can
 * share a script name (browsers' own component extensions use
 * `background.js`), so callers must confirm candidates, such as by comparing
 * manifests.
 */
export const findBackgroundCandidates = <T extends { type: string; url: string }>(
  targets: ReadonlyArray<T>,
  background: IExtensionBackground | undefined,
): T[] => {
  if (!background) {
    return [];
  }

  const byId = new Map<string, T>();
  for (const t of targets) {
    const id = extensionUrlId(t.url);
    if (
      id && !byId.has(id) && extensionTargetTypes.has(t.type) && matchesBackground(t, background)
    ) {
      byId.set(id, t);
    }
  }

  return [...byId.values()];
};
