import express from 'express';
import { timetableService } from '../../services';
import { requireAuth, requireClassAccess, withWriteQueue, postLimiter, readLimiter, getRouteParam } from './middleware';
import { validate, timetableSlotSchema, timetableSlotUpdateSchema } from '../../src/lib/validation';
import { io } from '../../server';
import type { TimetableSlot } from '../../src/types/db';

interface TimetableRow {
  id: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  subject: string;
  lesson: string;
}

export const timetableRouter = express.Router();

timetableRouter.get('/classes/:classId/timetable', readLimiter, requireClassAccess('classId'), async (req, res) => {
  try {
    const classId = getRouteParam(req, 'classId');
    const slots = await timetableService.getByClass(classId) as TimetableRow[];
    const mapped = slots.map((s) => ({
      id: s.id,
      dayOfWeek: s.day_of_week,
      startTime: s.start_time,
      endTime: s.end_time,
      subject: s.subject,
      lesson: s.lesson
    }));
    res.json(mapped);
  } catch (_error) {
    res.status(500).json({ error: 'Failed to fetch timetable' });
  }
});

timetableRouter.post('/classes/:classId/timetable', postLimiter, requireClassAccess('classId'), validate(timetableSlotSchema), withWriteQueue(async (req, res) => {
  const classId = getRouteParam(req, 'classId');
  const { id, dayOfWeek, startTime, endTime, subject, lesson } = req.body;

  await timetableService.insert(id, classId, dayOfWeek, startTime, endTime, subject, lesson);
  res.json({ success: true });
  io?.to(classId).emit('timetable_updated');
  return;
}));

timetableRouter.put('/:id', postLimiter, requireAuth, validate(timetableSlotUpdateSchema), withWriteQueue(async (req, res) => {
  const teacherId = req.teacherId;
  const timetableId = getRouteParam(req, 'id');
  const { dayOfWeek, startTime, endTime, subject, lesson } = req.body;

  const slot = await timetableService.getById(timetableId, teacherId);
  if (!slot) {
    return res.status(404).json({ error: 'Timetable slot not found or access denied' });
  }

  await timetableService.update({ day_of_week: dayOfWeek, start_time: startTime, end_time: endTime, subject, lesson }, timetableId, teacherId);
  res.json({ success: true });
  io?.to((slot as TimetableSlot).class_id).emit('timetable_updated');
  return;
}));

timetableRouter.delete('/:id', postLimiter, requireAuth, withWriteQueue(async (req, res) => {
  const teacherId = req.teacherId;
  const timetableId = getRouteParam(req, 'id');

  const slot = await timetableService.getById(timetableId, teacherId);
  if (!slot) {
    return res.status(404).json({ error: 'Timetable slot not found or access denied' });
  }

  await timetableService.delete(timetableId, teacherId);
  res.json({ success: true });
  io?.to((slot as TimetableSlot).class_id).emit('timetable_updated');
  return;
}));