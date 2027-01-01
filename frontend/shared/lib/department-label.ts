/**
 * The name of a department in a filter. Every office has its own Finance, so while departments of several offices are listed together the office
 * is part of the name. Once one office is chosen the name alone is enough.
 */
type WithOffice = { name: string; office?: { name?: string | null } | null; Office?: { name?: string | null } | null };

export function departmentLabel(department: WithOffice, oneOffice: boolean): string {
  const office = department.Office?.name || department.office?.name;
  return !oneOffice && office ? `${department.name} (${office})` : department.name;
}
