import { type Msg, msg } from "gt-i18n";

/** Asks before a provider keeps a login unencrypted, on a computer without a keychain. */
export const plaintextStorageQuestion = (provider: string, environment: string): Msg | string =>
  msg`${{ provider }} found no system keychain on ${{ environment }}. It can save your sign-in in a file there without encryption. Anyone who can read your files could use it.`;
