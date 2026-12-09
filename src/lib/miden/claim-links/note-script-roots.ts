/**
 * Pinned MAST root and byte length for the claimable Red Packet note script.
 *
 * The serialized script lives in `public/bread-links/note-scripts.json` and is
 * fetched lazily and verified against this root and length before any note is
 * created or reconstructed.
 */

export const CLAIM_LINKS_NOTE_SCRIPTS_ASSET_PATH = 'bread-links/note-scripts.json';

export const CLAIM_PACKET_SCRIPT_ROOT_HEX = '0x81b414b458c2b44b7ead2dcb10a2220d962a25ffd6e110ea474dc0cc2c9e4a3d';
export const CLAIM_PACKET_SCRIPT_BYTE_LENGTH = 753;

/** Maximum number of Red Packet slots bundled in a single send or batch reclaim transaction. */
export const MAX_RED_PACKET_SLOTS = 20;
