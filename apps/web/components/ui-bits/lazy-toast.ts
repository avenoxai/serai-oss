type SonnerToast = typeof import("sonner")["toast"];
type ToastOptions = Parameters<SonnerToast>[1];
export type ToastOwnership = () => boolean;

async function loadToast() {
  const mod = await import("sonner");
  return mod.toast;
}

export async function showToast(message: string, options?: ToastOptions, ownsToast?: ToastOwnership) {
  const toast = await loadToast();
  if (ownsToast && !ownsToast()) return;
  toast(message, options);
}

export async function showSuccessToast(message: string, options?: ToastOptions, ownsToast?: ToastOwnership) {
  const toast = await loadToast();
  if (ownsToast && !ownsToast()) return;
  toast.success(message, options);
}

export async function showErrorToast(message: string, options?: ToastOptions, ownsToast?: ToastOwnership) {
  const toast = await loadToast();
  if (ownsToast && !ownsToast()) return;
  toast.error(message, options);
}
