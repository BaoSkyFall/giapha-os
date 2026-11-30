import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { NotifiesAiReload } from '../ai/notifies-ai-reload.decorator';
import type { AuthUser } from '../common/auth-user';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Authz } from '../common/authz/matrix';
import {
  createPostSchema,
  createTagSchema,
  intParam,
  isUuid,
  parse,
  updatePostSchema,
} from './blog.schemas';
import { BlogService } from './blog.service';

const STATUSES = new Set(['draft', 'review', 'published']);

/** Public blog: published posts, taxonomy, view counter. Anonymous allowed. */
@Authz('blog.read')
@Controller('blog')
export class BlogPublicController {
  constructor(private readonly blog: BlogService) {}

  @Get()
  list(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('category') category?: string,
    @Query('search') search?: string,
  ) {
    return this.blog.publishedPosts(intParam(page, 1, 100000), intParam(limit, 9), category || undefined, search || undefined);
  }

  @Get('categories')
  categories() {
    return this.blog.categories();
  }

  @Get('tags')
  tags() {
    return this.blog.tags();
  }

  @Get('related')
  related(
    @Query('postId') postId?: string,
    @Query('categoryIds') categoryIds?: string,
    @Query('limit') limit?: string,
  ) {
    const ids = (categoryIds ?? '').split(',').map((s) => s.trim()).filter(isUuid);
    return this.blog.relatedPosts(postId && isUuid(postId) ? postId : '00000000-0000-0000-0000-000000000000', ids, intParam(limit, 3));
  }

  @Get('slug/:slug')
  bySlug(@Param('slug') slug: string, @CurrentUser() user?: AuthUser) {
    return this.blog.postBySlug(slug, user?.role === 'admin' || user?.role === 'editor');
  }

  /** Replaces RPC increment_blog_views. Not an AI-relevant write (views only). */
  @Post(':id/views')
  @HttpCode(200)
  views(@Param('id', ParseUUIDPipe) id: string) {
    return this.blog.incrementViews(id);
  }
}

/** Blog management (editor/admin). Every write feeds the AI vector store -> @NotifiesAiReload(). */
@Authz('blog.write')
@Controller('blog')
export class BlogAdminController {
  constructor(private readonly blog: BlogService) {}

  @Get('admin')
  list(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.blog.allPosts(
      intParam(page, 1, 100000),
      intParam(limit, 10),
      status && STATUSES.has(status) ? (status as 'draft' | 'review' | 'published') : undefined,
      search || undefined,
    );
  }

  @Get('admin/:id')
  byId(@Param('id', ParseUUIDPipe) id: string) {
    return this.blog.postById(id);
  }

  @Post()
  @NotifiesAiReload()
  create(@Body() body: unknown) {
    const { post, categoryIds, tagIds } = parse(createPostSchema, body);
    return this.blog.createPost(post, categoryIds, tagIds);
  }

  @Put(':id')
  @NotifiesAiReload()
  update(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const { post, categoryIds, tagIds } = parse(updatePostSchema, body);
    return this.blog.updatePost(id, post, categoryIds, tagIds);
  }

  @Delete(':id')
  @NotifiesAiReload()
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.blog.deletePost(id);
  }

  @Post('tags')
  @NotifiesAiReload()
  createTag(@Body() body: unknown) {
    return this.blog.createTag(parse(createTagSchema, body).name);
  }
}
