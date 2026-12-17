import express from 'express';
import { seatingService } from '../../services';
import { requireClassAccess, withWriteQueue, postLimiter, readLimiter, getRouteParam } from './middleware';
import { io } from '../../server';
import { validate, seatingSeatUpdatePayloadSchema, seatingLayoutPayloadSchema } from '../../src/lib/validation';
import type { SeatingLayoutRow } from '../../src/types/db';

export const seatingRouter = express.Router();

seatingRouter.get('/classes/:classId/seating', readLimiter, requireClassAccess('classId'), async (req, res) => {
  try {
    const classId = getRouteParam(req, 'classId');
    const layout = await seatingService.getByClass(classId) as SeatingLayoutRow[];
    const response: Record<string, string> = {};
    for (const row of layout) {
      response[row.seat_id] = row.student_id ?? '';
    }
    res.json(response);
  } catch (_error) {
    res.status(500).json({ error: 'Failed to fetch seating layout' });
  }
});

seatingRouter.post('/classes/:classId/seating', postLimiter, requireClassAccess('classId'), validate(seatingSeatUpdatePayloadSchema), withWriteQueue(async (req, res) => {
  const classId = getRouteParam(req, 'classId');
  const { seatId, studentId } = req.body;

  if (studentId === null) {
    await seatingService.deleteSeat(classId, seatId);
  } else {
    await seatingService.deleteStudent(classId, studentId);
    await seatingService.insert(classId, seatId, studentId);
  }
  res.json({ success: true });
  io?.to(classId).emit('seating_updated');
}));

seatingRouter.put('/classes/:classId/seating', postLimiter, requireClassAccess('classId'), validate(seatingLayoutPayloadSchema), withWriteQueue(async (req, res) => {
  const classId = getRouteParam(req, 'classId');
  const layout = req.body as Record<string, string>;

  await seatingService.saveLayout(classId, layout);
  res.json({ success: true });
  io?.to(classId).emit('seating_updated');
}));

seatingRouter.delete('/classes/:classId/seating', postLimiter, requireClassAccess('classId'), withWriteQueue(async (req, res) => {
  const classId = getRouteParam(req, 'classId');

  await seatingService.clear(classId);
  res.json({ success: true });
  io?.to(classId).emit('seating_updated');
}));