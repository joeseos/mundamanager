/** Adds or replaces a skill as the first entry, matching the server's newest-first order. */
export function withSkillFirst<T>(skills: Record<string, T>, name: string, skill: NoInfer<T>): Record<string, T> {
  const { [name]: _replaced, ...rest } = skills;
  return { [name]: skill, ...rest };
}
