import React from 'react';
import { UserAccessDialog } from './UserAccessDialog';

interface AdminMembersDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** 统一复用以人为中心的「人员与权限管理」面板 */
export const AdminMembersDialog: React.FC<AdminMembersDialogProps> = ({ open, onOpenChange }) => (
  <UserAccessDialog open={open} onOpenChange={onOpenChange} />
);
