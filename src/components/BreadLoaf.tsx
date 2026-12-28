import React from 'react';

export interface BreadLoafProps {
  /** Makes the gradient ids unique in the document. Use `useId` with the colons removed. */
  uid: string;
}

/**
 * The slice of bread with no face, in a 64 x 64 view box. `BreadMascot` and the Guardian wait scene draw their own
 * face on it, so the loaf has one drawing.
 */
export const BreadLoaf: React.FC<BreadLoafProps> = ({ uid }) => (
  <>
    <defs>
      <linearGradient id={`crust-${uid}`} x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stopColor="#E08B3C" />
        <stop offset="100%" stopColor="#A9581A" />
      </linearGradient>
      <linearGradient id={`crumb-${uid}`} x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stopColor="#FFF0CF" />
        <stop offset="100%" stopColor="#FAD59B" />
      </linearGradient>
    </defs>

    {/* Toasted crust silhouette */}
    <path
      d="M17 17 C17 11, 47 11, 47 17 C53 19, 55 26, 51 31 L50 47 C50 51.5, 46.5 54, 42 54 L22 54 C17.5 54, 14 51.5, 14 47 L13 31 C9 26, 11 19, 17 17 Z"
      fill={`url(#crust-${uid})`}
      stroke="#7C3B0C"
      strokeWidth="2"
      strokeLinejoin="round"
    />

    {/* Top crust highlight */}
    <path
      d="M20 15.5 C26 13.8, 38 13.8, 44 15.5"
      fill="none"
      stroke="#FDBA74"
      strokeWidth="1.6"
      strokeLinecap="round"
      opacity="0.7"
    />

    {/* Soft warm inner crumb */}
    <path
      d="M20 21.5 C20 18, 44 18, 44 21.5 C47.5 22.8, 48.5 27, 45.8 30 L45 45.5 C45 48, 43.2 49.5, 40.5 49.5 L23.5 49.5 C20.8 49.5, 19 48, 19 45.5 L18.2 30 C15.5 27, 16.5 22.8, 20 21.5 Z"
      fill={`url(#crumb-${uid})`}
    />

    {/* Subtle crumb freckles */}
    <circle cx="23" cy="24.5" r="1" fill="#E6AD63" opacity="0.5" />
    <circle cx="41.5" cy="44" r="1.1" fill="#E6AD63" opacity="0.45" />
    <circle cx="22.5" cy="43.5" r="0.9" fill="#E6AD63" opacity="0.4" />
  </>
);
