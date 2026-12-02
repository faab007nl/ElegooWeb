import { describe, expect, it } from 'vitest';
import {
  DISCORD_NOTIFICATIONS,
  defaultDiscordSettings,
  normaliseDiscordSettings,
} from '../discord-settings.js';
import { notificationKeyFor } from '../discord.js';

describe('discord settings', () => {
  it('defaults to every notification on and a step at or above the store interval', () => {
    const d = defaultDiscordSettings(10);
    expect(Object.values(d.events).every(Boolean)).toBe(true);
    expect(Object.keys(d.events)).toHaveLength(DISCORD_NOTIFICATIONS.length);
    expect(d.progressStep).toBe(10);
    expect(defaultDiscordSettings(30).progressStep).toBe(50);
  });

  it('merges a partial update and ignores junk', () => {
    const base = defaultDiscordSettings(10);
    const next = normaliseDiscordSettings(
      {
        events: { print_progress: false, bogus: false, error: 'no' },
        progressStep: 7,
        snapshots: false,
      },
      base,
    );
    expect(next.events.print_progress).toBe(false);
    expect(next.events.error).toBe(true);
    expect('bogus' in next.events).toBe(false);
    expect(next.progressStep).toBe(10);
    expect(next.snapshots).toBe(false);
    expect(base.events.print_progress).toBe(true);
  });

  it('returns the base for non-objects', () => {
    const base = defaultDiscordSettings(10);
    expect(normaliseDiscordSettings(null, base)).toEqual(base);
    expect(normaliseDiscordSettings([1], base)).toEqual(base);
  });

  it('maps print events to their switch', () => {
    expect(notificationKeyFor('connected')).toBe('connection');
    expect(notificationKeyFor('disconnected')).toBe('connection');
    expect(notificationKeyFor('sub_status_change')).toBe('firmware');
    expect(notificationKeyFor('print_progress')).toBe('print_progress');
  });
});
