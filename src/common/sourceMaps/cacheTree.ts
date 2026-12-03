/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { BinaryReader, BinaryWriter } from '../binaryEncoding';

const touched = Symbol('touched');

/**
 * Readily serializable tree of cache entries.
 */
export type CacheTree<T> = {
  data?: T;
  children: Record<string, CacheTree<T>>;
  [touched]?: number;
};

export namespace CacheTree {
  /** Creates a root for a new cache tree. */
  export function root<T>(): CacheTree<T> {
    return { children: {}, [touched]: 1 };
  }
  /**
   * Gets the cache entry at the given directory path. Assumes this is the
   * root cache entry, the directory has no relative parts, and is
   * separated with forward slashes.
   */
  export function getPath<T>(node: CacheTree<T>, directory: string) {
    node[touched] = 1;
    return _getDir(node, splitDir(directory), 0);
  }

  /**
   * Marks the node as having been touched, so prune() doesn't remove it.
   */
  export function touch<T>(node: CacheTree<T>) {
    node[touched] = 1;
  }

  /**
   * Marks the subtree as having been touched, so prune() doesn't remove it.
   */
  export function touchAll<T>(node: CacheTree<T>) {
    node[touched] = 2;
  }

  /**
   * Gets a child directory of the given name, creating it if it doesn't exist.
   */
  export function getOrMakeChild<T>(node: CacheTree<T>, name: string): CacheTree<T> {
    const child = (node.children[name] ??= { children: {} });
    child[touched] = 1;
    return child;
  }

  /**
   * Removes items in the tree that were not touched since being created.
   * Returns whether any items were removed.
   */
  export function prune<T>(node: CacheTree<T>): boolean {
    let removed = false;
    for (const name in node.children) {
      const child = node.children[name];
      switch (child[touched]) {
        case 1:
          removed = prune(child) || removed;
          break;
        case 2:
          break;
        default:
          delete node.children[name];
          removed = true;
      }
    }

    return removed;
  }

  /**
   * Serializes the tree to the writer, using `writeData` to write node data.
   */
  export function write<T>(
    w: BinaryWriter,
    node: CacheTree<T>,
    writeData: (w: BinaryWriter, data: T | undefined) => void,
  ) {
    writeData(w, node.data);
    let count = 0;
    for (const _ in node.children) {
      count++;
    }
    w.uint(count);
    for (const name in node.children) {
      w.string(name);
      write(w, node.children[name], writeData);
    }
  }

  /**
   * Reads a tree written with {@link write}.
   */
  export function read<T>(
    r: BinaryReader,
    readData: (r: BinaryReader) => T | undefined,
  ): CacheTree<T> {
    const node: CacheTree<T> = { children: {} };
    const data = readData(r);
    if (data !== undefined) {
      node.data = data;
    }
    for (let i = r.uint(); i > 0; i--) {
      const name = r.string();
      node.children[name] = read(r, readData);
    }
    return node;
  }

  function splitDir(dir: string) {
    const parts = dir.split(/\/|\\/);
    if (parts[0] === '') {
      parts.unshift();
    }

    return parts;
  }

  function _getDir<T>(node: CacheTree<T>, parts: string[], i: number): CacheTree<T> {
    const child = getOrMakeChild(node, parts[i]);
    if (i === parts.length - 1) {
      return child;
    }

    return _getDir(child, parts, i + 1);
  }
}
