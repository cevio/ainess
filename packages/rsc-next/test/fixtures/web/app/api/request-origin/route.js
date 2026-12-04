/** @param {Request} request */
export function GET(request) {
  return Response.redirect(new URL('/away', request.url))
}
