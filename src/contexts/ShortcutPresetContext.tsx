import React, { createContext, useContext } from 'react';
import type { ShortcutPreset } from '../types';
import { DEFAULT_SHORTCUT_PRESET } from '../utils/shortcutCatalog';

const ShortcutPresetContext = createContext<ShortcutPreset>(DEFAULT_SHORTCUT_PRESET);

export interface ShortcutPresetProviderProps {
  preset: ShortcutPreset;
  children: React.ReactNode;
}

export const ShortcutPresetProvider: React.FC<ShortcutPresetProviderProps> = ({
  preset,
  children,
}) => (
  <ShortcutPresetContext.Provider value={preset}>
    {children}
  </ShortcutPresetContext.Provider>
);

export function useShortcutPreset(): ShortcutPreset {
  return useContext(ShortcutPresetContext);
}
