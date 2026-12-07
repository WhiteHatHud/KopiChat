/** iPhone Safari only allows web push notifications once KopiChat is added to the home screen. */
export function requiresIosHomeScreenInstall(userAgent: string, standalone: boolean): boolean {
  return /iPhone|iPad|iPod/.test(userAgent) && !standalone;
}
