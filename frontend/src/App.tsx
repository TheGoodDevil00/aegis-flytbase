import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { CockpitPage } from './pages/CockpitPage';
import { IncidentReviewPage } from './pages/IncidentReviewPage';
import { IncidentRoomPage } from './pages/IncidentRoomPage';
import { JoinIncidentPage } from './pages/JoinIncidentPage';

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<CockpitPage />} />
        <Route path="/join/:joinToken" element={<JoinIncidentPage />} />
        <Route path="/incidents/:incidentId" element={<IncidentRoomPage />} />
        <Route path="/review/:incidentId" element={<IncidentReviewPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
