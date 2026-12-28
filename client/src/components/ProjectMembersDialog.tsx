import React from 'react';
import { UserAccessDialog } from './UserAccessDialog';

interface ProjectMembersDialogProps {
  projectId: string | null;
  projectName?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** 从具体项目进入时，统一打开以人为中心的「人员与权限管理」面板并预置当前项目上下文 */
export const ProjectMembersDialog: React.FC<ProjectMembersDialogProps> = ({
  projectId,
  projectName,
  open,
  onOpenChange,
}) => (
  <UserAccessDialog
    open={open}
    onOpenChange={onOpenChange}
    defaultProjectId={projectId}
    defaultProjectName={projectName}
  />
);
