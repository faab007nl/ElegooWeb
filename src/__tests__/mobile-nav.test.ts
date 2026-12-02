import { describe, expect, it } from 'vitest';
import { ALL_CARD_IDS } from '../ui/card-layout';
import { sectionOfCard } from '../ui/mobile-nav';

describe('mobile nav sections', () => {
  it('places every known card in a section', () => {
    for (const id of ALL_CARD_IDS)
      expect(sectionOfCard(id)).toMatch(/^(print|control|files|logs)$/);
  });
  it('groups the main cards as expected', () => {
    expect(sectionOfCard('camera-card')).toBe('print');
    expect(sectionOfCard('print-status-bar')).toBe('print');
    expect(sectionOfCard('toolhead-card')).toBe('control');
    expect(sectionOfCard('timelapse-card')).toBe('files');
    expect(sectionOfCard('log-card')).toBe('logs');
  });
  it('puts an unknown card under Print', () => {
    expect(sectionOfCard('some-future-card')).toBe('print');
  });
});
