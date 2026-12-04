export function GET(request: Request & { readonly nextUrl: URL }) {
  const location = new URL('/probe.txt', request.url)
  return Response.json({ origin: request.nextUrl.origin }, { status: 307, headers: { location: location.href } })
}
