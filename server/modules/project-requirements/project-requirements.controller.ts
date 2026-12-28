import { Body, Controller, Delete, Get, Param, Patch, Post, Req } from '@nestjs/common';
import { NeedLogin } from '@lark-apaas/fullstack-nestjs-core';
import type { Request } from 'express';
import { extractActor } from '@server/common/utils/actor.util';
import { ParseUuidNotFoundPipe } from '@server/common/pipes/uuid-param.pipe';
import type {
  CommitImportItemsRequest,
  CommitImportItemsResponse,
  CreatePackagePlanRequest,
  CreatePackageRequest,
  CreateProjectRequest,
  CreateSupplierRequest,
  ImportItemsPreviewResponse,
  ItemRequirementRevisionDto,
  PackageDto,
  PackagePlanDto,
  ProjectDto,
  ProjectItemDto,
  ProjectListVersionDto,
  SaveItemRevisionRequest,
  SheetChange,
  SupplierDto,
  UpdateItemMetadataRequest,
  UpdatePackageItemsRequest,
  UpdateProjectRequest,
  UpdateSupplierRequest,
} from '@shared/api.interface';
import { ItemsService } from './items.service';
import { PackagingService } from './packaging.service';
import { ProjectsSuppliersService } from './projects-suppliers.service';

@Controller('api/requirements')
@NeedLogin()
export class ProjectRequirementsController {
  constructor(
    private readonly projectsSuppliers: ProjectsSuppliersService,
    private readonly itemsService: ItemsService,
    private readonly packagingService: PackagingService,
  ) {}

  // --- Projects ---
  @Get('projects')
  async listProjects(@Req() req: Request): Promise<{ items: ProjectDto[] }> {
    return { items: await this.projectsSuppliers.listProjects(extractActor(req)) };
  }

  @Get('projects/:projectId')
  async getProject(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ): Promise<ProjectDto> {
    const actor=extractActor(req);
    return {...await this.projectsSuppliers.getProject(projectId, actor), viewerId:actor.userId};
  }

  @NeedLogin()
  @Post('projects')
  async createProject(@Req() req: Request, @Body() dto: CreateProjectRequest): Promise<ProjectDto> {
    return this.projectsSuppliers.createProject(dto, extractActor(req));
  }

  @NeedLogin()
  @Patch('projects/:projectId')
  async updateProject(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: UpdateProjectRequest,
  ): Promise<ProjectDto> {
    return this.projectsSuppliers.updateProject(projectId, dto, extractActor(req));
  }

  @NeedLogin()
  @Delete('projects/:projectId')
  async deleteProject(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ): Promise<{ deleted: true }> {
    return this.projectsSuppliers.deleteProject(projectId, extractActor(req));
  }

  // --- Suppliers ---
  @Get('suppliers')
  async listSuppliers(@Req() req: Request): Promise<{ items: SupplierDto[] }> {
    return { items: await this.projectsSuppliers.listSuppliers(extractActor(req)) };
  }

  @NeedLogin()
  @Post('suppliers')
  async createSupplier(@Req() req: Request, @Body() dto: CreateSupplierRequest): Promise<SupplierDto> {
    return this.projectsSuppliers.createSupplier(dto, extractActor(req));
  }

  @NeedLogin()
  @Patch('suppliers/:supplierId')
  async updateSupplier(
    @Req() req: Request,
    @Param('supplierId', ParseUuidNotFoundPipe) supplierId: string,
    @Body() dto: UpdateSupplierRequest,
  ): Promise<SupplierDto> {
    return this.projectsSuppliers.updateSupplier(supplierId, dto, extractActor(req));
  }

  @NeedLogin()
  @Delete('suppliers/:supplierId')
  async deleteSupplier(
    @Req() req: Request,
    @Param('supplierId', ParseUuidNotFoundPipe) supplierId: string,
  ): Promise<{ mode: 'deleted' | 'archived'; supplierId: string }> {
    return this.projectsSuppliers.deleteOrArchiveSupplier(supplierId, extractActor(req));
  }

  // --- Project Items & Revisions ---
  @Get('projects/:projectId/item-list-versions')
  async listItemListVersions(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ): Promise<{ activeListVersionNo: number; items: ProjectListVersionDto[] }> {
    return this.itemsService.listProjectListVersions(projectId, extractActor(req));
  }

  @Get('projects/:projectId/items')
  async listItems(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ): Promise<{ items: ProjectItemDto[] }> {
    return { items: await this.itemsService.listProjectItems(projectId, extractActor(req)) };
  }

  @Get('projects/:projectId/items/:itemId/revisions')
  async listRevisions(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('itemId', ParseUuidNotFoundPipe) itemId: string,
  ): Promise<{ items: ItemRequirementRevisionDto[] }> {
    return {
      items: await this.itemsService.listItemRevisions(projectId, itemId, extractActor(req)),
    };
  }

  @NeedLogin()
  @Post('projects/:projectId/items/sheet')
  saveSheet(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: { rows: SheetChange[]; idempotencyKey: string },
  ) {
    return this.itemsService.saveSheet(projectId, dto, extractActor(req));
  }

  @NeedLogin()
  @Post('projects/:projectId/items/save-revision')
  async saveItemRevision(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: SaveItemRevisionRequest,
  ): Promise<{ itemId: string; revisionId: string; revisionNo: number; replayed: boolean }> {
    return this.itemsService.saveItemRevision(projectId, dto, extractActor(req));
  }

  @NeedLogin()
  @Patch('projects/:projectId/items/:itemId/metadata')
  async updateItemMetadata(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('itemId', ParseUuidNotFoundPipe) itemId: string,
    @Body() dto: UpdateItemMetadataRequest,
  ): Promise<ProjectItemDto> {
    return this.itemsService.updateItemMetadata(projectId, itemId, dto, extractActor(req));
  }

  @NeedLogin()
  @Post('projects/:projectId/items/import-preview')
  async previewImport(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() body: { fileName: string; base64Content: string },
  ): Promise<ImportItemsPreviewResponse> {
    return this.itemsService.previewStandardExcel(
      projectId,
      body.fileName,
      body.base64Content,
      extractActor(req),
    );
  }

  @NeedLogin()
  @Post('projects/:projectId/items/import-commit')
  async commitImport(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: CommitImportItemsRequest,
  ): Promise<CommitImportItemsResponse> {
    return this.itemsService.commitImportItems(projectId, dto, extractActor(req));
  }

  // --- Package Plans & Packages ---
  @Get('projects/:projectId/package-plans')
  async listPackagePlans(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
  ): Promise<{ items: PackagePlanDto[] }> {
    return { items: await this.packagingService.listPlans(projectId, extractActor(req)) };
  }

  @NeedLogin()
  @Post('projects/:projectId/package-plans')
  async createPackagePlan(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: CreatePackagePlanRequest,
  ): Promise<PackagePlanDto> {
    return this.packagingService.createPlan(projectId, dto, extractActor(req));
  }

  @NeedLogin()
  @Post('projects/:projectId/packages')
  async createPackage(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Body() dto: CreatePackageRequest,
  ): Promise<PackageDto> {
    return this.packagingService.createPackage(projectId, dto, extractActor(req));
  }

  @NeedLogin()
  @Patch('projects/:projectId/packages/:packageId/items')
  async updatePackageItems(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('packageId', ParseUuidNotFoundPipe) packageId: string,
    @Body() dto: UpdatePackageItemsRequest,
  ): Promise<PackageDto> {
    return this.packagingService.updatePackageItems(projectId, packageId, dto, extractActor(req));
  }

  @NeedLogin()
  @Delete('projects/:projectId/packages/:packageId')
  async deletePackage(
    @Req() req: Request,
    @Param('projectId', ParseUuidNotFoundPipe) projectId: string,
    @Param('packageId', ParseUuidNotFoundPipe) packageId: string,
  ): Promise<{ deleted: true }> {
    return this.packagingService.deletePackage(projectId, packageId, extractActor(req));
  }
}
