import { useEffect, useState } from 'react';
import type { DeviceInfo, IncidentRecord, Participant } from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { saveIncidentSession } from '../store/incident.store';
import { TESTIDS } from '../testids';
import { SITE_HOME_DEFAULT } from '../utils/geo';
import { IconX } from './Icons';

export interface StartIncidentModalProps {
  devices: DeviceInfo[];
  onClose: () => void;
  onCreated: (incidentId: string) => void;
}

export function StartIncidentModal({ devices, onClose, onCreated }: StartIncidentModalProps) {
  const drones = devices.filter((d) => d.type === 'drone');
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [severity, setSeverity] = useState<'moderate' | 'major' | 'critical'>('critical');
  const [ownerName, setOwnerName] = useState('Incident Commander');
  const [selectedDrones, setSelectedDrones] = useState<string[]>(() => drones.map((d) => d.id));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const toggleDrone = (id: string) => {
    setSelectedDrones((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('Incident title is required');
      return;
    }
    if (drones.length > 0 && selectedDrones.length === 0) {
      setError('Select at least one drone to assign');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiFetch<{
        incident: IncidentRecord;
        participant: Participant;
        joinToken: string;
        participantToken: string;
        ownerToken: string;
        reviewToken: string;
      }>('/api/incidents', {
        method: 'POST',
        body: {
          title: title.trim(),
          summary: summary.trim(),
          severity,
          ownerName: ownerName.trim() || 'Incident Commander',
          ownerRole: 'drone_ops',
          location: SITE_HOME_DEFAULT,
          assignedDroneIds: selectedDrones,
        },
      });
      saveIncidentSession({
        incidentId: res.incident.id,
        participantToken: res.participantToken,
        ownerToken: res.ownerToken,
        reviewToken: res.reviewToken,
        participantId: res.participant.id,
        joinToken: res.joinToken,
      });
      onCreated(res.incident.id);
    } catch (err) {
      setError((err as Error).message);
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Start incident"
      data-testid={TESTIDS.startIncidentModal}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form className="modal-card" onSubmit={handleSubmit}>
        <div className="modal-header">
          <h3>Start incident</h3>
          <button type="button" className="btn-ghost" onClick={onClose} aria-label="Close">
            <IconX size={16} />
          </button>
        </div>

        <div className="field-group">
          <label htmlFor="inc-title">Incident title</label>
          <input
            id="inc-title"
            type="text"
            className="field-input"
            placeholder="Warehouse 4 chemical fire"
            data-testid={TESTIDS.incidentTitleInput}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            autoFocus
          />
        </div>

        <div className="field-group">
          <label htmlFor="inc-owner">Your name</label>
          <input
            id="inc-owner"
            type="text"
            className="field-input"
            value={ownerName}
            onChange={(e) => setOwnerName(e.target.value)}
          />
        </div>

        <div className="field-group">
          <label>Severity</label>
          <div className="chip-grid">
            {(['moderate', 'major', 'critical'] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                className={`choice-pill ${severity === lvl ? 'active' : ''}`}
                onClick={() => setSeverity(lvl)}
              >
                <span className={`severity-dot severity-${lvl}`} />
                {lvl === 'moderate' ? 'Moderate' : lvl === 'major' ? 'Major' : 'Critical'}
              </button>
            ))}
          </div>
        </div>

        <div className="field-group">
          <label>Assigned drones</label>
          <div className="chip-grid">
            {drones.length === 0 && <span className="muted" style={{ fontSize: 12 }}>All available fleet drones will join once online</span>}
            {drones.map((d) => (
              <button
                key={d.id}
                type="button"
                className={`choice-pill ${selectedDrones.includes(d.id) ? 'active' : ''}`}
                onClick={() => toggleDrone(d.id)}
              >
                {d.name}
              </button>
            ))}
          </div>
        </div>

        <div className="field-group">
          <label htmlFor="inc-summary">Initial brief</label>
          <textarea
            id="inc-summary"
            className="field-textarea"
            placeholder="Reported smoke and venting near loading bay"
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
          />
        </div>

        {error && <div style={{ color: 'var(--error-50)', fontSize: 12 }}>{error}</div>}

        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting} data-testid={TESTIDS.incidentCreateSubmit}>
            {submitting ? 'Starting…' : 'Start incident'}
          </button>
        </div>
      </form>
    </div>
  );
}
