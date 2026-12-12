import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ProductArt } from './ui';

describe('ProductArt (Phase 15 photos)', () => {
  it('with a photo: one <img> listing every size, the version in each URL, lazy below the fold', () => {
    render(<ProductArt category="footwear" productId={42} imageVersion={3} alt="Sneaker" />);
    const img = screen.getByRole('img', { name: 'Sneaker' });
    expect(img.getAttribute('srcset')).toBe(
      '/media/products/42/3/320.webp 320w, /media/products/42/3/640.webp 640w, /media/products/42/3/1280.webp 1280w',
    );
    expect(img.getAttribute('src')).toBe('/media/products/42/3/640.webp');
    expect(img.getAttribute('loading')).toBe('lazy');
  });

  it('the big product-page photo loads at once', () => {
    render(<ProductArt category="footwear" size="lg" productId={42} imageVersion={1} alt="Sneaker" />);
    const img = screen.getByRole('img', { name: 'Sneaker' });
    expect(img.getAttribute('loading')).toBe('eager');
    expect(img.getAttribute('src')).toBe('/media/products/42/1/1280.webp');
  });

  it('no photo yet (null or missing version): the emoji art, no image request', () => {
    const { container } = render(<ProductArt category="footwear" productId={42} imageVersion={null} />);
    expect(container.querySelector('img')).toBeNull();
  });
});
