import { createContext, useContext } from 'react';

/** The surface of the `DetailCard` a component is drawn in, if any. */
export type DetailCardSurface = 'fill' | 'outline' | 'plain' | null;

export const DetailCardSurfaceContext = createContext<DetailCardSurface>(null);

/** Read by a value that changes its own look on the plain surface (a `CopyChip` drops its pill there). */
export const useDetailCardSurface = (): DetailCardSurface => useContext(DetailCardSurfaceContext);
