import { describe, it, expect } from 'vitest';
import {
  iconMap,
  getCategoryIcon,
  getCategoryDisplay,
} from '@/components/transactions/categoryDisplay';
import '@/lib/categorization/categories';

describe('iconMap', () => {
  it('has entries for expected icon names', () => {
    expect(iconMap['ShoppingCart']).toBeDefined();
    expect(iconMap['Utensils']).toBeDefined();
    expect(iconMap['Home']).toBeDefined();
  });

  it('every value is a truthy renderable (React component)', () => {
    for (const [name, icon] of Object.entries(iconMap)) {
      expect(icon, `iconMap["${name}"] should be truthy`).toBeTruthy();
    }
  });
});

describe('getCategoryIcon', () => {
  it('returns correct icon for known category', () => {
    const icon = getCategoryIcon('groceries');
    expect(icon).toBe(iconMap.ShoppingCart);
  });

  it('returns HelpCircle for unknown category', () => {
    const icon = getCategoryIcon('nonexistent');
    expect(icon).toBe(iconMap.HelpCircle);
  });

  it('returns HelpCircle for category without icon', () => {
    const icon = getCategoryIcon('other');
    expect(icon).toBe(iconMap.HelpCircle);
  });
});

describe('getCategoryDisplay', () => {
  it('returns display info for known category', () => {
    const display = getCategoryDisplay('groceries');
    expect(display.name).toBe('Groceries');
    expect(display.icon).toBe(iconMap.ShoppingCart);
    expect(display.color).toBeTruthy();
  });

  it('returns Unknown for unknown category', () => {
    const display = getCategoryDisplay('nonexistent');
    expect(display.name).toBe('Unknown');
    expect(display.icon).toBe(iconMap.HelpCircle);
  });
});
