import { Routes, Route, Link, Navigate, useLocation, useParams } from 'react-router-dom'
import HomePage from './pages/HomePage'
import MultiPeerSessionPage from './pages/MultiPeerSessionPage'
import AdminPage from './pages/AdminPage'
import { ProtectedRoute } from './components'
import { isRoomToken } from './services/SignalingService'
import { readInvite } from './services/roomInvite'

function RoomRoute() {
  const { sessionId } = useParams()
  const location = useLocation()
  const invite = readInvite(location.hash)
  if (!isRoomToken(sessionId) || location.search || !invite) {
    return <InviteNotice title="This invitation is incomplete" message="Ask the host to copy and share the complete invite link." />
  }
  return <MultiPeerSessionPage key={`${sessionId}:${invite.hostPin}`} initialInvite={invite} />
}

function InviteNotice({ title, message }: { title: string; message: string }) {
  return <main className="relative mx-auto max-w-md p-6 pt-20">
    <h1 className="text-2xl font-bold">{title}</h1>
    <p className="my-4">{message}</p>
    <Link to="/" className="text-purple-300 underline">Return to Sendie</Link>
  </main>
}

function ExpiredInvite() {
  const location = useLocation()
  if (location.search || location.hash) return <Navigate replace to={location.pathname} />
  return <InviteNotice title="This invitation has expired" message="This link is for an older version of Sendie. Ask the host for a new invite link." />
}

function App() {
  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-950 via-indigo-950 to-slate-900 text-slate-100">
      {/* Soft accent glow at the top so the brand feel persists without
          a saturated purple plateau dominating the page. Pointer-events
          off so it never intercepts clicks. */}
      <div
        aria-hidden
        className="pointer-events-none fixed inset-x-0 top-0 -z-0 h-[400px] bg-[radial-gradient(ellipse_at_top,_rgba(139,92,246,0.18),transparent_60%)]"
      />
      <Routes>
        <Route 
          path="/" 
          element={
            <ProtectedRoute>
              <HomePage />
            </ProtectedRoute>
          } 
        />
        <Route path="/v3/s/:sessionId" element={<RoomRoute />} />
        <Route path="/v3/s" element={<RoomRoute />} />
        <Route path="/v2/s/*" element={<ExpiredInvite />} />
        <Route path="/s/*" element={<ExpiredInvite />} />
        <Route 
          path="/admin" 
          element={
            <ProtectedRoute requireAdmin>
              <AdminPage />
            </ProtectedRoute>
          } 
        />
      </Routes>
    </div>
  )
}

export default App
