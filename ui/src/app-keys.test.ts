import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AppState } from '@shared/api';
import { DEFAULT_CONFIG } from '@shared/schema';
import { App } from './App';
import { TaskInput } from './components/TaskInput';
import { applyState, resetStore } from './store';

function stateFor(root: string): AppState {
  return {
    repo: { root, name: root.split('/').pop()!, branch: 'main', config: DEFAULT_CONFIG, trust: { pending: [], waiting: false } },
    tasks: [],
    records: [],
    sessions: [],
    graph: { nodes: [], edges: [] },
    recent: [root],
    linking: [],
    away: [],
    images: [],
  };
}

function findByType(node: ReactNode, target: unknown): ReactElement | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByType(child, target);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  if (node.type === target) return node;
  return findByType((node.props as { children?: ReactNode }).children, target);
}

describe('App repo-keyed inputs (T-427)', () => {
  beforeEach(() => {
    resetStore();
  });

  it('keys TaskInput by active repo.root so switching A -> B remounts it and drops drafts/images from A', () => {
    const capture = (): ReactNode => {
      let tree: ReactNode = null;
      function Probe() {
        tree = App();
        return null;
      }
      renderToStaticMarkup(createElement(Probe));
      return tree;
    };

    const repoA = 'C:/work/repo-a';
    const repoB = 'C:/work/repo-b';

    applyState(stateFor(repoA));
    const elA = findByType(capture(), TaskInput);
    expect(elA).not.toBeNull();
    expect(elA?.key).toBe(repoA);

    applyState(stateFor(repoB));
    const elB = findByType(capture(), TaskInput);
    expect(elB).not.toBeNull();
    expect(elB?.key).toBe(repoB);
    expect(elB?.key).not.toBe(elA?.key);
  });
});
