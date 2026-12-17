import express from 'express';
import { eventService, isPostgres } from '../../services';
import db from '../../db';
import { requireAuth, requireClassAccess, withWriteQueue, postLimiter, readLimiter, getRouteParam } from './middleware';
import { validate, eventPayloadSchema, eventUpdateSchema } from '../../src/lib/validation';
import { io } from '../../server';
import type { CalendarEvent } from '../../src/types/db';

interface EventPayload {
  id: string;
  date: string;
  title: string;
  type: string;
  description?: string | null;
}

export const eventRouter = express.Router();

eventRouter.get('/classes/:classId/events', readLimiter, requireClassAccess('classId'), async (req, res) => {
  try {
    const classId = getRouteParam(req, 'classId');
    const events = await eventService.getByClass(classId);
    res.json(events);
  } catch (_error) {
    res.status(500).json({ error: 'Failed to fetch events' });
  }
});

eventRouter.post('/classes/:classId/events', postLimiter, requireClassAccess('classId'), validate(eventPayloadSchema), withWriteQueue(async (req, res) => {
  const classId = getRouteParam(req, 'classId');

  const events = (Array.isArray(req.body) ? req.body : [req.body]) as EventPayload[];
  if (!isPostgres() && events.length > 1) {
    const insertMany = db.transaction((items: EventPayload[]) => {
      for (const e of items) {
        eventService.insert(e.id, classId, e.date, e.title, e.type, e.description || null);
      }
    });
    insertMany(events);
  } else {
    for (const e of events) {
      await eventService.insert(e.id, classId, e.date, e.title, e.type, e.description || null);
    }
  }
  res.json({ success: true });
  io?.to(classId).emit('events_updated');
  return;
}));

eventRouter.put('/:id', postLimiter, requireAuth, validate(eventUpdateSchema), withWriteQueue(async (req, res) => {
  const teacherId = req.teacherId;
  const eventId = getRouteParam(req, 'id');
  const { date, title, type, description } = req.body;

  const event = await eventService.getById(eventId, teacherId) as CalendarEvent | undefined;
  if (!event) {
    return res.status(404).json({ error: 'Event not found or access denied' });
  }

  await eventService.update({
    date: date !== undefined ? date : event.date,
    title: title !== undefined ? title : event.title,
    type: type !== undefined ? type : event.type,
    description: description !== undefined ? description : event.description,
  }, eventId, teacherId);
  res.json({ success: true });
  io?.to(event.class_id).emit('events_updated');
  return;
}));

eventRouter.delete('/:id', postLimiter, requireAuth, withWriteQueue(async (req, res) => {
  const teacherId = req.teacherId;
  const eventId = getRouteParam(req, 'id');

  const event = await eventService.getById(eventId, teacherId);
  if (!event) {
    return res.status(404).json({ error: 'Event not found or access denied' });
  }

  await eventService.delete(eventId, teacherId);
  res.json({ success: true });
  io?.to((event as CalendarEvent).class_id).emit('events_updated');
  return;
}));