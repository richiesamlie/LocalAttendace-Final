import express from 'express';
import { randomUUID } from 'crypto';
import { classService, teacherService, inviteService, studentService, recordService, eventService, timetableService, noteService, seatingService, DEFAULT_SCHOOL_ID } from '../../services';
import { requireAuth, requireClassAccess, requireClassOwner, requireRole, resolveCallerSchoolId, withWriteQueue, postLimiter, readLimiter, getRouteParam } from './middleware';
import { validate, classSchema, classUpdateSchema, classTeacherAddSchema, classTeacherRoleUpdateSchema, classInviteCreateSchema } from '../../src/lib/validation';
import type { ClassWithRole, ClassTeacher } from '../../src/types/db';

export const classRouter = express.Router();

classRouter.get('/', readLimiter, requireAuth, async (req, res) => {
  try {
    const teacherId = req.teacherId;

    const isGlobalAdmin = await teacherService.getIsAdmin(teacherId);
    if (isGlobalAdmin) {
      const callerSchoolId = await resolveCallerSchoolId(req);
      const allClasses = await classService.getAll(callerSchoolId) as ClassWithRole[];
      const mapped = allClasses.map((c) => ({
        id: c.id,
        teacher_id: c.teacher_id,
        name: c.name,
        school_id: c.school_id,
        owner_name: c.owner_name || c.teacher_name,
        role: 'administrator' as const,
      }));
      return res.json(mapped);
    }

    const classes = await classService.getByTeacher(teacherId);
    return res.json(classes);
  } catch (_error) {
    return res.status(500).json({ error: 'Failed to fetch classes' });
  }
});

classRouter.post('/', postLimiter, requireAuth, validate(classSchema), withWriteQueue(async (req, res) => {
  const teacherId = req.teacherId;

  const isGlobalAdmin = await teacherService.getIsAdmin(teacherId);
  if (!isGlobalAdmin) {
    const canCreate = await classService.canCreateClass(teacherId);
    if (!canCreate) {
      return res.status(403).json({ error: 'You already manage a Homeroom class. To teach other classes, please ask their owners to invite you as a Subject Teacher.' });
    }
  }

  const callerSchoolId = await resolveCallerSchoolId(req);
  const { id, name } = req.body;
  await classService.insert(id, teacherId, name, callerSchoolId);
  return res.json({ id, teacher_id: teacherId, name, school_id: callerSchoolId });
}));

classRouter.put('/:id', postLimiter, requireAuth, validate(classUpdateSchema), withWriteQueue(async (req, res) => {
  const teacherId = req.teacherId;
  const { name } = req.body;

  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    return res.status(400).json({ error: 'Class name is required' });
  }
  if (name.trim().length > 200) {
    return res.status(400).json({ error: 'Class name must be 200 characters or less' });
  }

  const classIdParam = getRouteParam(req, 'id');
  const isGlobalAdmin = await teacherService.getIsAdmin(teacherId);
  if (isGlobalAdmin) {
    const callerSchoolId = await resolveCallerSchoolId(req);
    const existingClass = await classService.getExistingById(classIdParam);
    if (!existingClass || (existingClass.school_id || DEFAULT_SCHOOL_ID) !== callerSchoolId) {
      return res.status(404).json({ error: 'Class not found or access denied' });
    }
  } else {
    const access = await classService.isClassTeacher(classIdParam, teacherId) as ClassTeacher | null | undefined;
    if (!access || access.role !== 'owner') {
      return res.status(403).json({ error: 'Only the Homeroom Teacher can update the class' });
    }
  }
  await classService.update(name.trim(), classIdParam, teacherId);
  return res.json({ success: true });
}));

classRouter.delete('/:id', postLimiter, requireAuth, withWriteQueue(async (req, res) => {
  const teacherId = req.teacherId;

  const classIdParam = getRouteParam(req, 'id');
  const isGlobalAdmin = await teacherService.getIsAdmin(teacherId);
  if (isGlobalAdmin) {
    const callerSchoolId = await resolveCallerSchoolId(req);
    const existingClass = await classService.getExistingById(classIdParam);
    if (!existingClass || (existingClass.school_id || DEFAULT_SCHOOL_ID) !== callerSchoolId) {
      return res.status(404).json({ error: 'Class not found or access denied' });
    }
  } else {
    const access = await classService.isClassTeacher(classIdParam, teacherId) as ClassTeacher | null | undefined;
    if (!access || access.role !== 'owner') {
      return res.status(403).json({ error: 'Only the Homeroom Teacher can delete the class' });
    }
  }
  await classService.delete(classIdParam, teacherId);
  return res.json({ success: true });
}));

classRouter.get('/:classId/dashboard-payload', readLimiter, requireClassAccess('classId'), async (req, res) => {
  try {
    const classId = getRouteParam(req, 'classId');
    const [students, records, events, timetable, dailyNotes, seatingLayout] = await Promise.all([
      studentService.getByClass(classId, false),
      recordService.getByClass(classId),
      eventService.getByClass(classId),
      timetableService.getByClass(classId),
      noteService.getByClass(classId),
      seatingService.getByClass(classId),
    ]);

    const mappedStudents = (students as Array<{
      id: string;
      name: string;
      roll_number?: string | null;
      parent_name?: string | null;
      parent_phone?: string | null;
      is_flagged?: number | boolean;
      is_archived?: number | boolean;
    }>).map((s) => ({
      id: s.id,
      name: s.name,
      rollNumber: s.roll_number ?? '',
      parentName: s.parent_name ?? '',
      parentPhone: s.parent_phone ?? '',
      isFlagged: !!s.is_flagged,
      isArchived: !!s.is_archived,
    }));

    const mappedRecords = (records as Array<{
      student_id: string;
      date: string;
      status: string;
      reason?: string | null;
    }>).map((r) => ({
      studentId: r.student_id,
      date: r.date,
      status: r.status,
      reason: r.reason ?? undefined,
    }));

    const mappedEvents = (events as Array<{
      id: string;
      date: string;
      title: string;
      type: string;
      description?: string | null;
    }>).map((e) => ({
      id: e.id,
      date: e.date,
      title: e.title,
      type: e.type,
      description: e.description ?? undefined,
    }));

    const mappedTimetable = (timetable as Array<{
      id: string;
      day_of_week: number;
      start_time: string;
      end_time: string;
      subject: string;
      lesson: string;
    }>).map((t) => ({
      id: t.id,
      dayOfWeek: t.day_of_week,
      startTime: t.start_time,
      endTime: t.end_time,
      subject: t.subject,
      lesson: t.lesson,
    }));

    const mappedDailyNotes: Record<string, string> = {};
    for (const n of dailyNotes as Array<{ date: string; note: string }>) {
      mappedDailyNotes[n.date] = n.note;
    }

    const mappedSeatingLayout: Record<string, string> = {};
    for (const seat of seatingLayout as Array<{ seat_id: string; student_id: string | null }>) {
      mappedSeatingLayout[seat.seat_id] = seat.student_id ?? '';
    }

    return res.json({
      students: mappedStudents,
      records: mappedRecords,
      events: mappedEvents,
      timetable: mappedTimetable,
      dailyNotes: mappedDailyNotes,
      seatingLayout: mappedSeatingLayout,
    });
  } catch (_error) {
    return res.status(500).json({ error: 'Failed to fetch dashboard payload' });
  }
});

classRouter.get('/:classId/teachers', readLimiter, requireClassAccess('classId'), async (req, res) => {
  try {
    const classId = getRouteParam(req, 'classId');
    const teachers = await classService.getTeachers(classId);
    return res.json(teachers);
  } catch (_error) {
    return res.status(500).json({ error: 'Failed to fetch class teachers' });
  }
});

classRouter.post('/:classId/teachers', postLimiter, requireClassOwner('classId'), validate(classTeacherAddSchema), withWriteQueue(async (req, res) => {
  const classId = getRouteParam(req, 'classId');

  const { teacherId: newTeacherId } = req.body;
  if (!newTeacherId) {
    return res.status(400).json({ error: 'teacherId is required' });
  }

  const callerSchoolId = await resolveCallerSchoolId(req);
  const existing = await teacherService.getById(newTeacherId);
  if (!existing || (existing.school_id || DEFAULT_SCHOOL_ID) !== callerSchoolId) {
    return res.status(404).json({ error: 'Teacher not found' });
  }

  const hasAccess = await classService.isClassTeacher(classId, newTeacherId);
  if (hasAccess) {
    return res.status(400).json({ error: 'Teacher already has access to this class' });
  }

  await classService.addTeacher(classId, newTeacherId, 'teacher');
  return res.json({ success: true });
}));

classRouter.delete('/:classId/teachers/:teacherId', postLimiter, requireClassOwner('classId'), withWriteQueue(async (req, res) => {
  const teacherId = req.teacherId;
  const classId = getRouteParam(req, 'classId');
  const targetTeacherId = getRouteParam(req, 'teacherId');

  if (targetTeacherId === teacherId) {
    return res.status(400).json({ error: 'Cannot remove yourself' });
  }

  await classService.removeTeacher(classId, targetTeacherId);
  return res.json({ success: true });
}));

classRouter.put('/:classId/teachers/:teacherId/role', postLimiter, requireClassOwner('classId'), validate(classTeacherRoleUpdateSchema), withWriteQueue(async (req, res) => {
  const classId = getRouteParam(req, 'classId');
  const targetTeacherId = getRouteParam(req, 'teacherId');
  const { role } = req.body;

  const validRoles = ['owner', 'teacher', 'assistant'];
  if (!validRoles.includes(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }

  const existing = await classService.isClassTeacher(classId, targetTeacherId);
  if (!existing) {
    return res.status(404).json({ error: 'Teacher not found in this class' });
  }

  await classService.updateTeacherRole(role, classId, targetTeacherId);
  return res.json({ success: true });
}));

classRouter.post('/:classId/invites', postLimiter, requireRole('classId', 'teacher'), validate(classInviteCreateSchema), withWriteQueue(async (req, res) => {
  const teacherId = req.teacherId;
  const classId = getRouteParam(req, 'classId');
  const { role, expiresInHours } = req.body;

  const validRoles = ['teacher', 'assistant'];
  const inviteRole = role || 'teacher';
  if (!validRoles.includes(inviteRole)) {
    return res.status(400).json({ error: 'Invalid role. Must be teacher or assistant' });
  }

  const expiryHours = Math.min(Math.max(Number(expiresInHours) || 48, 1), 720);
  const expiresAt = new Date(Date.now() + expiryHours * 60 * 60 * 1000).toISOString();

  const code = `inv-${randomUUID().slice(0, 12)}`;
  await inviteService.insert(code, classId, inviteRole, teacherId, expiresAt);

  const inviteUrl = `${req.protocol}://${req.get('host')}/invite/${code}`;
  return res.json({ success: true, code, inviteUrl, role: inviteRole, expiresAt });
}));

classRouter.get('/:classId/invites', readLimiter, requireRole('classId', 'teacher'), async (req, res) => {
  try {
    await inviteService.deleteExpired();
    const codes = await inviteService.getByClass(getRouteParam(req, 'classId'));
    return res.json(codes);
  } catch (_error) {
    return res.status(500).json({ error: 'Failed to fetch invite codes' });
  }
});

classRouter.delete('/:classId/invites/:code', postLimiter, requireRole('classId', 'teacher'), withWriteQueue(async (req, res) => {
  const classId = getRouteParam(req, 'classId');
  const code = getRouteParam(req, 'code');
  const invite = await inviteService.getByCode(code) as { class_id?: string } | undefined | null;
  if (!invite || invite.class_id !== classId) {
    return res.status(404).json({ error: 'Invite code not found' });
  }
  await inviteService.delete(code, classId);
  return res.json({ success: true });
}));
