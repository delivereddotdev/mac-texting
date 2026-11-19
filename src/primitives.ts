/**
 * Branded primitives that more than one module speaks. A brand stops two strings that mean
 * different things from being swapped by accident. A value gets its brand once, where it is
 * parsed, and is trusted after that.
 */

declare const brand: unique symbol;
export type Brand<T, Name extends string> = T & { readonly [brand]: Name };

/** A moment in time as ISO 8601 UTC. Comes from the app clock or from a Messages timestamp. */
export type Instant = Brand<string, "Instant">;

/** A BCP 47 language tag such as "en", "zh", "ko" or "es". Not limited to the site's three. */
export type LanguageTag = Brand<string, "LanguageTag">;

export type Stoppable = { stop(): Promise<void> };
