// 0.3 WebServer authenticates required routes and passes the Peer. Calling
// admit again would access connection.authentication outside its Cordis scope.
// 0.2 handlers have no Peer and must perform admission themselves.
export function admitted(ctx, req, res, peer) {
  if (peer) return true
  const result = ctx.get('connection')?.admit(req)
  if (result && !('rejection' in result)) return true
  res.writeHead(result?.rejection ?? 403)
  res.end()
  return false
}
