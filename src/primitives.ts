declare const brand: unique symbol;
export type Brand<T, Name extends string> = T & { readonly [brand]: Name };

export type Instant = Brand<string, "Instant">;

export type LanguageTag = Brand<string, "LanguageTag">;

export type Stoppable = { stop(): Promise<void> };
