'use server'

/** @param {string} _previous @param {FormData} form */
export async function saveNative(_previous, form) {
  return `Native saved ${String(form.get('title'))}`
}
