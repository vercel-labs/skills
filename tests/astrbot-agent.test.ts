import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAstrBotInstalled, isAstrBotProjectInstalled } from '../src/agents/definitions.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('AstrBot agent detection', () => {
  it('does not treat a bare project data/ directory as AstrBot', () => {
    const cwd = '/tmp/project';
    const exists = (path: string) =>
      path === join(cwd, 'data') || path === join(cwd, 'data', '.gitkeep');

    expect(isAstrBotInstalled(cwd, '/tmp/home', exists)).toBe(false);
  });

  it('does not treat data/skills alone as AstrBot', () => {
    const cwd = '/tmp/project';
    const exists = (path: string) => path === join(cwd, 'data', 'skills');

    expect(isAstrBotInstalled(cwd, '/tmp/home', exists)).toBe(false);
  });

  it('detects AstrBot from ASTRBOT_ROOT', () => {
    vi.stubEnv('ASTRBOT_ROOT', '/opt/astrbot');
    expect(isAstrBotInstalled('/tmp/project', '/tmp/home', () => false)).toBe(true);
  });

  it('ignores whitespace-only ASTRBOT_ROOT', () => {
    vi.stubEnv('ASTRBOT_ROOT', '   ');
    expect(isAstrBotInstalled('/tmp/project', '/tmp/home', () => false)).toBe(false);
  });

  it('detects AstrBot from ~/.astrbot', () => {
    const home = '/tmp/home';
    const exists = (path: string) => path === join(home, '.astrbot');

    expect(isAstrBotInstalled('/tmp/project', home, exists)).toBe(true);
  });

  it('detects AstrBot from cwd/astrbot', () => {
    const cwd = '/tmp/astrbot-project';
    const exists = (path: string) => path === join(cwd, 'astrbot');

    expect(isAstrBotInstalled(cwd, '/tmp/home', exists)).toBe(true);
  });

  it('detects AstrBot from data/plugins', () => {
    const cwd = '/tmp/astrbot-project';
    const exists = (path: string) => path === join(cwd, 'data', 'plugins');

    expect(isAstrBotInstalled(cwd, '/tmp/home', exists)).toBe(true);
  });
});

describe('AstrBot project-local markers', () => {
  it('does not treat bare data/ as a project marker', () => {
    const cwd = '/tmp/project';
    const exists = (path: string) => path === join(cwd, 'data');

    expect(isAstrBotProjectInstalled(cwd, exists)).toBe(false);
  });

  it('does not treat ASTRBOT_ROOT as a project marker', () => {
    vi.stubEnv('ASTRBOT_ROOT', '/opt/astrbot');
    expect(isAstrBotProjectInstalled('/tmp/project', () => false)).toBe(false);
  });

  it('does not treat ~/.astrbot as a project marker', () => {
    const home = '/tmp/home';
    const exists = (path: string) => path === join(home, '.astrbot');

    expect(isAstrBotProjectInstalled('/tmp/project', exists)).toBe(false);
  });

  it('detects cwd/astrbot as a project marker', () => {
    const cwd = '/tmp/astrbot-project';
    const exists = (path: string) => path === join(cwd, 'astrbot');

    expect(isAstrBotProjectInstalled(cwd, exists)).toBe(true);
  });

  it('detects data/plugins as a project marker', () => {
    const cwd = '/tmp/astrbot-project';
    const exists = (path: string) => path === join(cwd, 'data', 'plugins');

    expect(isAstrBotProjectInstalled(cwd, exists)).toBe(true);
  });
});
