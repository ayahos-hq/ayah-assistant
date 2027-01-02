import { describe, expect, it } from 'vitest';
import { getProductForDepartment, getProductInfo, listFeaturedProducts } from '@goblin/shared';

describe('product catalog', () => {
  it('exposes the featured product experiences', () => {
    const featured = listFeaturedProducts().map((product) => product.name);
    expect(featured).toEqual([
      'Research Ayah',
      'Coding Ayah',
      'Finance Ayah',
      'Strategy Ayah',
      'Operations Ayah',
    ]);
  });

  it('maps product ids to internal departments', () => {
    expect(getProductInfo('finance')?.departmentId).toBe('reasoning');
    expect(getProductInfo('operations')?.departmentId).toBe('tool_use');
    expect(getProductInfo('research')?.departmentId).toBe('research');
  });

  it('provides a deterministic department fallback surface', () => {
    expect(getProductForDepartment('research')?.name).toBe('Research Ayah');
    expect(getProductForDepartment('reasoning')?.departmentId).toBe('reasoning');
  });
});
