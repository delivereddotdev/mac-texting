export const CONTACT_FIELDS = [
  { key: "parentName", label: "Parent's name" },
  { key: "childName", label: "Child's name" },
  { key: "childGrade", label: "Child's grade" },
  { key: "homeAddress", label: "Home address" },
  { key: "notes", label: "Notes" },
] as const satisfies readonly { key: string; label: string }[];

export function fieldLabel(key: string): string {
  return CONTACT_FIELDS.find((field) => field.key === key)?.label ?? key;
}
