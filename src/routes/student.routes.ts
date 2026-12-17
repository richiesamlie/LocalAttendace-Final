import express from 'express';
import { studentService, isPostgres } from '../../services';
import db from '../../db';
import { requireAuth, requireClassAccess, withWriteQueue, postLimiter, readLimiter, getRouteParam } from './middleware';
import { validate, studentSchema, studentUpdateSchema, studentSyncPayloadSchema } from '../../src/lib/validation';
import { io } from '../../server';

interface StudentDbRow {
  id: string;
  name: string;
  roll_number?: string | null;
  parent_name?: string | null;
  parent_phone?: string | null;
  is_flagged?: number | boolean;
  is_archived?: number | boolean;
}

interface StudentSyncItem {
  id: string;
  name: string;
  rollNumber: string;
  parentName?: string | null;
  parentPhone?: string | null;
  isFlagged?: boolean;
  isArchived?: boolean;
}

export const studentRouter = express.Router();

studentRouter.get('/:classId/students', readLimiter, requireClassAccess('classId'), async (req, res) => {
  try {
    const classId = getRouteParam(req, 'classId');
    const includeArchived = req.query.includeArchived === 'true';
    const students = await studentService.getByClass(classId, includeArchived) as StudentDbRow[];
    const mapped = students.map((s) => ({
      id: s.id,
      name: s.name,
      rollNumber: s.roll_number,
      parentName: s.parent_name,
      parentPhone: s.parent_phone,
      isFlagged: !!s.is_flagged,
      isArchived: !!s.is_archived
    }));
    res.json(mapped);
  } catch (_error) {
    res.status(500).json({ error: 'Failed to fetch students' });
  }
});

studentRouter.post('/:classId/students', postLimiter, requireClassAccess('classId'), validate(studentSchema), withWriteQueue(async (req, res) => {
  const classId = getRouteParam(req, 'classId');
  const { id, name, rollNumber, parentName, parentPhone, isFlagged } = req.body;
  await studentService.insert(id, classId, name, rollNumber, parentName || null, parentPhone || null, isFlagged ? 1 : 0);
  res.json({ success: true });
  io?.to(classId).emit('students_updated');
}));

studentRouter.put('/:id', postLimiter, requireAuth, validate(studentUpdateSchema), withWriteQueue(async (req, res) => {
  const teacherId = req.teacherId;
  const studentId = getRouteParam(req, 'id');

  const student = await studentService.getById(studentId, teacherId) as { id: string; class_id: string } | null;
  if (!student) {
    return res.status(404).json({ error: 'Student not found or access denied' });
  }

  const { name, rollNumber, parentName, parentPhone, isFlagged, isArchived } = req.body;
  const updateData: Record<string, unknown> = {};
  if (name !== undefined) updateData.name = name;
  if (rollNumber !== undefined) updateData.roll_number = rollNumber;
  if (parentName !== undefined) updateData.parent_name = parentName;
  if (parentPhone !== undefined) updateData.parent_phone = parentPhone;
  if (isFlagged !== undefined) updateData.is_flagged = isFlagged ? 1 : 0;
  if (isArchived !== undefined) updateData.is_archived = isArchived ? 1 : 0;

  await studentService.update(updateData, studentId, teacherId);
  res.json({ success: true });
  if (student.class_id) io?.to(student.class_id).emit('students_updated');
  return;
}));

studentRouter.delete('/:id', postLimiter, requireAuth, withWriteQueue(async (req, res) => {
  const teacherId = req.teacherId;
  const studentId = getRouteParam(req, 'id');

  const student = await studentService.getById(studentId, teacherId) as { id: string; class_id: string } | null;
  if (!student) {
    return res.status(404).json({ error: 'Student not found or access denied' });
  }

  await studentService.archive(studentId, teacherId);
  res.json({ success: true });
  if (student?.class_id) io?.to(student.class_id).emit('students_updated');
  return;
}));

studentRouter.post('/:classId/students/sync', postLimiter, requireClassAccess('classId'), validate(studentSyncPayloadSchema), withWriteQueue(async (req, res) => {
  const classId = getRouteParam(req, 'classId');
  const teacherId = req.teacherId;

  const { students } = req.body as { students: StudentSyncItem[] };

  const existing = await studentService.getByClass(classId, true) as StudentDbRow[];
  const existingMap = new Map<string, StudentDbRow>();
  for (const s of existing as StudentDbRow[]) {
    existingMap.set(s.id, s);
  }

  const toInsert = students.filter((s) => !existingMap.has(s.id));
  const toUpdate = students.filter((s) => existingMap.has(s.id));

  if (!isPostgres() && (toInsert.length + toUpdate.length > 1)) {
    const syncTx = db.transaction(() => {
      for (const s of toInsert) {
        studentService.insert(s.id, classId, s.name, s.rollNumber, s.parentName || null, s.parentPhone || null, s.isFlagged ? 1 : 0);
      }
      for (const s of toUpdate) {
        const updateData: Record<string, unknown> = {
          name: s.name,
          roll_number: s.rollNumber,
          parent_name: s.parentName || null,
          parent_phone: s.parentPhone || null,
          is_flagged: s.isFlagged ? 1 : 0,
          is_archived: s.isArchived ? 1 : 0
        };
        studentService.update(updateData, s.id, teacherId);
      }
    });
    syncTx();
  } else {
    for (const s of toInsert) {
      await studentService.insert(s.id, classId, s.name, s.rollNumber, s.parentName || null, s.parentPhone || null, s.isFlagged ? 1 : 0);
    }
    for (const s of toUpdate) {
      const updateData: Record<string, unknown> = {
        name: s.name,
        roll_number: s.rollNumber,
        parent_name: s.parentName || null,
        parent_phone: s.parentPhone || null,
        is_flagged: s.isFlagged ? 1 : 0,
        is_archived: s.isArchived ? 1 : 0
      };
      await studentService.update(updateData, s.id, teacherId);
    }
  }

  res.json({ success: true, inserted: toInsert.length, updated: toUpdate.length });
  io?.to(classId).emit('students_updated');
  return;
}));