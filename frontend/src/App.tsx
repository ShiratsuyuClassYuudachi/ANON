import { useEffect, useState, type ReactElement } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { api } from './api/client';
import { useAuth } from './auth';
import Layout from './components/Layout';
import DemoBadge from './components/DemoBadge';
import { OnboardingDialog } from './components/onboarding/OnboardingDialog';
import { startTour } from './components/onboarding/tour';
import { Skeleton } from './components/ui/skeleton';
import Admin from './pages/Admin';
import DocsPage from './pages/DocsPage';
import DownloadFile from './pages/DownloadFile';
import IntakeWorkbench from './pages/IntakeWorkbench';
import PersonalInvite from './pages/PersonalInvite';
import InviteAccept from './pages/InviteAccept';
import Login from './pages/Login';
import Me from './pages/Me';
import OnsitePage from './pages/OnsitePage';
import ProjectHome from './pages/ProjectHome';
import Projects from './pages/Projects';
import PublicLostFound from './pages/PublicLostFound';
import PublicDeliverableUpload from './pages/PublicDeliverableUpload';
import PublicStageForm from './pages/PublicStageForm';
import PublicStageReceipt from './pages/PublicStageReceipt';
import Register from './pages/Register';
import RundownScreenPage from './pages/RundownScreenPage';
import WorkSheetPrint from './pages/WorkSheetPrint';

function RequireAuth({ children }: { children: ReactElement }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading)
    return (
      <div className="mx-auto w-full max-w-3xl space-y-3 px-4 py-6">
        <Skeleton className="h-10 w-1/3" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  if (!user) return <Navigate to="/login" state={{ from: location }} replace />;
  return children;
}

function OnboardingGate() {
  const { user, refresh } = useAuth();
  const location = useLocation();
  const nav = useNavigate();
  const [showSlides, setShowSlides] = useState(false);
  useEffect(() => {
    if (user && !user.onboardedAt && location.pathname === '/projects') setShowSlides(true);
  }, [user, location.pathname]);
  const finish = async (tour: boolean) => {
    setShowSlides(false);
    try {
      await api('/api/me/onboarded', { method: 'POST', body: {} });
      await refresh();
    } catch {
      /* 落库失败不阻塞用户 */
    }
    if (tour) void startTour({ nav });
  };
  if (!user) return null;
  return <OnboardingDialog open={showSlides} onSkip={() => finish(false)} onStartTour={() => finish(true)} />;
}

export default function App() {
  const { user } = useAuth();
  return (
    <>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/invite/person" element={<PersonalInvite />} />
        <Route path="/register" element={<Register />} />
        <Route path="/lf/:token" element={<PublicLostFound />} />
        <Route path="/screen/:token" element={<RundownScreenPage />} />
        <Route path="/s/form/:token" element={<PublicStageForm />} />
        <Route path="/s/receipt/:token" element={<PublicStageReceipt />} />
        <Route path="/s/deliverable/:token" element={<PublicDeliverableUpload />} />
        <Route
          path="/invite/:token"
          element={
            <RequireAuth>
              <InviteAccept />
            </RequireAuth>
          }
        />
        <Route
          path="/p/:id/work-sheet/print"
          element={
            <RequireAuth>
              <WorkSheetPrint />
            </RequireAuth>
          }
        />
        <Route
          path="/dl/:id"
          element={
            <RequireAuth>
              <DownloadFile />
            </RequireAuth>
          }
        />
        <Route
          element={
            <RequireAuth>
              <Layout key={user?.id} />
            </RequireAuth>
          }
        >
          <Route path="/" element={<Navigate to="/projects" replace />} />
          <Route path="/projects" element={<Projects />} />
          <Route path="/p/:id" element={<ProjectHome />} />
          <Route path="/p/:id/intake" element={<IntakeWorkbench />} />
          <Route path="/p/:id/intake/:batchId" element={<IntakeWorkbench />} />
          <Route path="/p/:id/onsite" element={<OnsitePage />} />
          <Route path="/me" element={<Me />} />
          <Route path="/help" element={<DocsPage />} />
          <Route path="/admin" element={<Admin />} />
        </Route>
      </Routes>
      <DemoBadge />
      <OnboardingGate />
    </>
  );
}
