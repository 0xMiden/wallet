/** The page that follows one private bridge. */
export const privateBridgePath = (txId: string): string => `/private-bridge/${encodeURIComponent(txId)}`;
