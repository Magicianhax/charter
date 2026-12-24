// Charter's Base Builder Code: a public id that tells Base which app a transaction came from. It moves no money and
// grants nothing; contracts ignore it. https://docs.base.org/specifications/builder-codes/overview
import { concatHex, stringToHex, type Hex } from 'viem';

/** The "Charter" project on dashboard.base.org. */
export const BUILDER_CODE = 'bc_v9i1kzti';

/** ERC-8021 schema 0, for a transaction Charter signs itself: the code, its length in one byte, the schema, the marker. */
export const BUILDER_CODE_SUFFIX: Hex = concatHex([
  stringToHex(BUILDER_CODE),
  `0x${BUILDER_CODE.length.toString(16).padStart(2, '0')}`,
  '0x00',
  '0x80218021802180218021802180218021',
]);

/** Calldata with the code at its end. For a wallet client that sends for itself, set `dataSuffix` instead. */
export const withBuilderCode = (data: Hex): Hex => concatHex([data, BUILDER_CODE_SUFFIX]);
