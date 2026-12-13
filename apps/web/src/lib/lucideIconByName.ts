// Import lazily: one chunk avoids lucide-react/dynamic emitting about 1,900 icon chunks.
import { icons, type LucideIcon } from "lucide-react";

declare const __LUCIDE_ICON_ALIASES__: Readonly<Record<string, string>>;
const byName = new Map<string, LucideIcon>(Object.entries(icons));

// Match Lucide export naming to resolve deprecated aliases saved by older overrides.
function toPascalName(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

// Lucide digit names can differ from this inverse; both forms resolve through toPascalName.
function toKebabName(pascalName: string): string {
  return (pascalName.match(/[A-Z][a-z]*|[0-9]+[a-z]*/g) ?? []).join("-").toLowerCase();
}

export const lucideIconNames: ReadonlyArray<string> = Object.keys(icons).map(toKebabName);

export function lucideIconByName(name: string): LucideIcon | undefined {
  const exported = toPascalName(name);
  const base = exported.startsWith("Lucide")
    ? exported.slice(6)
    : exported.endsWith("Icon")
      ? exported.slice(0, -4)
      : exported;
  return byName.get(__LUCIDE_ICON_ALIASES__[base] ?? base);
}
