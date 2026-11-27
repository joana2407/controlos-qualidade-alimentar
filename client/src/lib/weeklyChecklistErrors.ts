export function weeklyChecklistSaveErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "Não foi possível guardar a área.";
  try {
    const issues: unknown = JSON.parse(message);
    if (Array.isArray(issues) && issues.length && issues.every(issue => issue && typeof issue === "object" && "code" in issue)) {
      const titleIssue = issues.some(issue => Array.isArray(issue.path) && issue.path.includes("title"));
      return titleIssue
        ? "Não foi possível validar o título deste ponto semanal. Atualize a página e retome os pontos por guardar."
        : "Não foi possível validar os dados deste ponto semanal. Confirme o resultado e as observações e retome os pontos por guardar.";
    }
  } catch {
    // Ordinary operational errors are already human-readable and remain intact.
  }
  return message;
}
