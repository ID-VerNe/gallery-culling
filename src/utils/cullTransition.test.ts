import { describe, expect, it } from 'vitest';
import {
  normalizeCullFlag,
  normalizeCullState,
  transitionCullState,
} from './cullTransition';
import type { MetaState } from './cullCommand';

const state = (over: Partial<MetaState> = {}): MetaState => ({
  rating: 0,
  flag: 'none',
  label: '',
  ...over,
});

describe('transitionCullState —— 评分与淘汰互斥', () => {
  it('给已淘汰照片打正星级（单张与批量）：清除 reject 为 none，保留色标', () => {
    const rejected = state({ rating: 0, flag: 'reject', label: 'Red' });

    expect(
      transitionCullState(rejected, { kind: 'rate', value: 4 }, { toggle: false }),
    ).toEqual({ rating: 4, flag: 'none', label: 'Red' });

    expect(
      transitionCullState(rejected, { kind: 'rate', value: 4 }, { toggle: true }),
    ).toEqual({ rating: 4, flag: 'none', label: 'Red' });
  });

  it('给已淘汰照片打 0 星：保持 reject（没有赋予正星级）', () => {
    const rejected = state({ rating: 0, flag: 'reject' });
    expect(transitionCullState(rejected, { kind: 'rate', value: 0 })).toEqual({
      rating: 0,
      flag: 'reject',
      label: '',
    });
  });

  it('pick 与星级正交：给保留照片打星仍保留 pick', () => {
    const picked = state({ rating: 2, flag: 'pick', label: 'Green' });
    expect(transitionCullState(picked, { kind: 'rate', value: 5 })).toEqual({
      rating: 5,
      flag: 'pick',
      label: 'Green',
    });
  });

  it('单张 toggle=true 同星再按归零；批量 toggle=false 保持设为 N 星', () => {
    const threeStars = state({ rating: 3, flag: 'pick', label: 'Blue' });

    expect(
      transitionCullState(threeStars, { kind: 'rate', value: 3 }, { toggle: true }),
    ).toEqual({ rating: 0, flag: 'pick', label: 'Blue' });

    expect(
      transitionCullState(threeStars, { kind: 'rate', value: 3 }, { toggle: false }),
    ).toEqual({ rating: 3, flag: 'pick', label: 'Blue' });
  });

  it('标记为 reject 时清除已有星级为 0，保留色标', () => {
    const rated = state({ rating: 4, flag: 'none', label: 'Yellow' });
    expect(transitionCullState(rated, { kind: 'flag', value: 'reject' })).toEqual({
      rating: 0,
      flag: 'reject',
      label: 'Yellow',
    });
  });

  it('标记为 pick 或 none 时保留已有星级与色标', () => {
    const rated = state({ rating: 3, flag: 'none', label: 'Purple' });
    expect(transitionCullState(rated, { kind: 'flag', value: 'pick' })).toEqual({
      rating: 3,
      flag: 'pick',
      label: 'Purple',
    });
    expect(
      transitionCullState(state({ rating: 3, flag: 'pick' }), { kind: 'flag', value: 'none' }),
    ).toEqual({ rating: 3, flag: 'none', label: '' });
  });

  it('色标：toggle=true 同色取消，toggle=false 始终设为目标色标', () => {
    const red = state({ rating: 4, flag: 'pick', label: 'Red' });

    expect(
      transitionCullState(red, { kind: 'label', value: 'Red' }, { toggle: true }),
    ).toEqual({ rating: 4, flag: 'pick', label: '' });

    expect(
      transitionCullState(red, { kind: 'label', value: 'Red' }, { toggle: false }),
    ).toEqual({ rating: 4, flag: 'pick', label: 'Red' });

    expect(
      transitionCullState(red, { kind: 'label', value: 'Blue' }, { toggle: true }),
    ).toEqual({ rating: 4, flag: 'pick', label: 'Blue' });
  });

  it('clear 清除星级与旗标，但保留色标', () => {
    const full = state({ rating: 5, flag: 'pick', label: 'Red' });
    expect(transitionCullState(full, { kind: 'clear' })).toEqual({
      rating: 0,
      flag: 'none',
      label: 'Red',
    });
  });
});

describe('normalizeCullState —— 外部导入归一化', () => {
  it('同时带正星级与 reject 的记录归零星级，保证与 XMP Rating=-1 一致', () => {
    expect(normalizeCullState({ rating: 4, flag: 'reject', label: 'Red' })).toEqual({
      rating: 0,
      flag: 'reject',
      label: 'Red',
    });
  });

  it('pick 与 none 原样保留星级与色标', () => {
    expect(normalizeCullState({ rating: 5, flag: 'pick', label: 'Green' })).toEqual({
      rating: 5,
      flag: 'pick',
      label: 'Green',
    });
    expect(normalizeCullState({ rating: 3, flag: 'none', label: '' })).toEqual({
      rating: 3,
      flag: 'none',
      label: '',
    });
  });

  it('未知旗标字符串收敛为 none', () => {
    expect(normalizeCullFlag('unknown')).toBe('none');
    expect(normalizeCullState({ rating: 2, flag: 'bogus', label: '' })).toEqual({
      rating: 2,
      flag: 'none',
      label: '',
    });
  });
});
