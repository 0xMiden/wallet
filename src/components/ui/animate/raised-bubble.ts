/**
 * The raised bubble a tab-like control slides under the selected item: the top action bar's pill and
 * the segmented control's selection. White with a soft drop in light mode, lit `fill` in dark (the
 * `raised` tokens), sinking to the pressed shadow while its item is held — so the item carries
 * `group`. Callers add only its inset.
 */
export const raisedBubbleClassName =
  'rounded-full bg-raised shadow-raised transition-shadow group-active:shadow-raised-pressed';

/**
 * The soft finish: a white button with rounded sides and no outline, drawn by its shading alone. The face is an overlay
 * on `raised`; each user adds `shadow-soft` and the pressed shadow its own way. Only for what floats over the page (the
 * bottom bar's selected tab and the plus): everything on the page itself is flat.
 */
export const softFaceClassName = 'bg-raised bg-[image:var(--ds-soft-face)]';

/** The same finish on the app icon's warm off-white, for the Bread button. */
export const breadFaceClassName = 'bg-bread-face bg-[image:var(--ds-soft-face)]';

/** The same bubble in the soft finish, for the bottom nav. */
export const softBubbleClassName = `rounded-full ${softFaceClassName} shadow-soft transition-shadow group-active:shadow-soft-pressed`;
