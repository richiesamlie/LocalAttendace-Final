import express from 'express';
import { noteService } from '../../services';
import { requireClassAccess, withWriteQueue, postLimiter, readLimiter, getRouteParam } from './middleware';
import { io } from '../../server';
import { validate, dailyNotePayloadSchema } from '../../src/lib/validation';
import type { DailyNote } from '../../src/types/db';

export const noteRouter = express.Router();

noteRouter.get('/classes/:classId/daily-notes', readLimiter, requireClassAccess('classId'), async (req, res) => {
  try {
    const classId = getRouteParam(req, 'classId');
    const notes = await noteService.getByClass(classId) as DailyNote[];
    const response: Record<string, string> = {};
    for (const row of notes) {
      response[row.date] = row.note;
    }
    res.json(response);
  } catch (_error) {
    res.status(500).json({ error: 'Failed to fetch daily notes' });
  }
});

noteRouter.post('/classes/:classId/daily-notes', postLimiter, requireClassAccess('classId'), validate(dailyNotePayloadSchema), withWriteQueue(async (req, res) => {
  const classId = getRouteParam(req, 'classId');
  const { date, note } = req.body;

  if (!date || note === undefined) {
    return res.status(400).json({ error: 'date and note are required' });
  }

  await noteService.upsert(classId, date, note);
  res.json({ success: true });
  io?.to(classId).emit('notes_updated');
  return;
}));